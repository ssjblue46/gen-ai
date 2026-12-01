"use strict";

// NEGOTIATION ENGINE
//
// The game, not the AI, decides prices. The player's offer is parsed here and
// compared with fixed rules. The LLM is only told the result and asked to say it
// in character. The client then applies the deal to the next `buy` command.
//
// Same rules in every condition (A, B, C), so only the dialogue differs.

const BASE = { potion: 20, sword: 60, shield: 40 };
const SELL = { potion: 10, sword: 30, shield: 20 };
const FLOOR_PCT = 0.7;    // lowest price the merchant will ever accept
const INSULT_PCT = 0.4;   // offers below this are refused outright
const MAX_UNITS = 5;      // one deal covers at most this many items
const DEAL_TTL = 8;       // dialogue turns a deal stays valid

const ITEM = "(potion|sword|shield)s?";

function findItem(text) {
    const m = /\b(potion|sword|shield)s?\b/i.exec(String(text || ""));
    return m ? m[1].toLowerCase() : null;
}

function build(price, qty, item, perUnit) {
    const unit = (perUnit || qty <= 1) ? price : price / qty;
    const rounded = Math.round(unit);
    if (!Number.isFinite(rounded) || rounded <= 0) return null;
    return { item: item.toLowerCase(), unit: rounded, qty: Math.max(1, qty) };
}

function parseOffer(text, lastItem) {
    const t = String(text || "").toLowerCase().replace(/[’`]/g, "'").trim();
    let m;

    // "15 for a potion", "10 gold per sword", "100 gold for 10 potions"
    m = new RegExp(`(\\d+)\\s*(?:gold|gp|coins?)?\\s*(?:for|per)\\s*(?:(\\d+)\\s*)?(?:a |an |one |the |each )?\\s*${ITEM}\\b`).exec(t);
    if (m) return build(+m[1], m[2] ? +m[2] : 1, m[3], /\b(each|per|apiece)\b/.test(t));

    // "12 gold each sword", "12 apiece for a sword"
    m = new RegExp(`(\\d+)\\s*(?:gold|gp|coins?)?\\s*(?:each|apiece)\\s*(?:for\\s*)?(?:a |an |one |the )?${ITEM}\\b`).exec(t);
    if (m) return build(+m[1], 1, m[2], true);

    // "potion for 15", "3 potions for 40", "sword at 40"
    m = new RegExp(`(?:(\\d+)\\s*)?${ITEM}\\s*(?:for|at)\\s*(\\d+)\\b`).exec(t);
    if (m) return build(+m[3], m[1] ? +m[1] : 1, m[2], /\b(each|per|apiece)\b/.test(t));

        // "17 gold one potion", "17 gold for a potion" (money word required, so "3 potion" is not a price)
    m = new RegExp(`(\\d+)\\s*(?:gold|gp|coins?)\\s*(?:for\\s*)?(?:a |an |one |1 |the )?${ITEM}\\b`).exec(t);
    if (m) return build(+m[1], 1, m[2], true);

    // "2 potions 30 gold", "2 potions for 30 gold"
    m = new RegExp(`(\\d+)\\s*${ITEM}\\s*(?:for\\s*)?(\\d+)\\s*(?:gold|gp|coins?)`).exec(t);
    if (m) return build(+m[3], +m[1], m[2], /\b(each|per|apiece)\b/.test(t));

    const ctxItem = findItem(t) || lastItem || null;

    if (ctxItem) {
        // "2 of them for 30", "buy 2 for 30", "take 3 at 50"
        m = /(?:\b(?:buy|take|get|want)\s+)?(\d+)\s*(?:of\s+(?:them|those|these|it)|pcs|pieces)?\s*(?:for|at)\s*(\d+)\b/.exec(t);
        if (m && (/\bof\s+(?:them|those|these|it)\b/.test(t) || /\b(?:buy|take|get|want)\s+\d+/.test(t))) {
            return build(+m[2], +m[1], ctxItem, /\b(each|per|apiece)\b/.test(t));
        }

        // "10% off", "20 percent discount"
        m = /(\d+)\s*(?:%|percent)/.exec(t);
        if (m && +m[1] > 0 && +m[1] < 90) {
            return build(BASE[ctxItem] * (1 - +m[1] / 100), 1, ctxItem, true);
        }

        // "5 gold discount", "take 5 off", "discount of 5"
        m = /(\d+)\s*(?:gold|gp|coins?)?\s*(?:off|discount)\b/.exec(t) || /\b(?:discount|off)\s*(?:of\s*)?(\d+)\b/.exec(t);
        if (m && +m[1] > 0 && +m[1] < BASE[ctxItem]) {
            return build(BASE[ctxItem] - +m[1], 1, ctxItem, true);
        }
    }

    // bare number about the item we were just discussing: "15 for one", "how about 15?"
    if (lastItem) {
        m = /^(?:(?:how about|what about|make it|ok(?:ay)?|i'?ll give|i'?ll pay|offer|say|then|and)\s+)*(\d+)\s*(?:gold|gp|coins?)?(?:\s*(?:for|per)\s*(?:one|1|it|that|each))?\s*[?.!]*$/.exec(t);
        if (m) return build(+m[1], 1, lastItem, true);
    }
    return null;
}

// ctx: { text, lastItem, mood, rude, bargain }
function decide(ctx) {
    const offer = parseOffer(ctx.text, ctx.lastItem);
    const item = offer ? offer.item : (findItem(ctx.text) || ctx.lastItem || null);

    if (!offer && !(ctx.bargain && item)) return { kind: "none" };

    const base = BASE[item];

    if (ctx.rude || ctx.mood === "angry") return { kind: "refuse", item, base };
    if (!offer) return { kind: "ask_offer", item, base };

    const o = offer.unit;
    const floor = Math.ceil(base * FLOOR_PCT);
    const units = Math.min(offer.qty, MAX_UNITS);

    if (o >= base) return { kind: "at_list", item, base, offer: o };
    if (o >= floor) return { kind: "accept", item, base, offer: o, price: o, units };
    if (o >= Math.ceil(base * INSULT_PCT)) {
        const price = Math.min(base - 1, Math.max(floor, Math.ceil((o + base) / 2)));
        return { kind: "counter", item, base, offer: o, price, units };
    }
    return { kind: "lowball", item, base, offer: o };
}

function dealFor(decision) {
    if (decision.kind === "accept" || decision.kind === "counter") {
        return { item: decision.item, price: decision.price, uses: decision.units, ttl: DEAL_TTL };
    }
    return null;
}

// Text added to the LLM prompt: a result the model must voice but cannot change.
function describeForPrompt(d) {
    if (d.kind === "none") return "";
    const head = "NEGOTIATION RESULT (decided by the game, not by you; do not change any number):\n";
    const tail = "\nSay this in 1-2 sentences, in character.";
    const lines = {
        refuse: `You refuse to bargain with someone who has insulted you or angered you. No discount now. The ${d.item} stays ${d.base} gold.`,
        ask_offer: `The player wants a discount on the ${d.item} but named no price. Ask what price they offer. Do not name a lower price yourself. List price: ${d.base} gold.`,
        at_list: `The player offered ${d.offer} gold, at or above the list price. The ${d.item} costs ${d.base} gold. Tell them to type 'buy ${d.item}'.`,
        accept: `DEAL: you accept ${d.price} gold for the ${d.item} (up to ${d.units} item(s) at that price). State exactly ${d.price} gold and tell them to type 'buy ${d.item}' to claim it.`,
        counter: `You refuse their offer of ${d.offer} gold. Counter with exactly ${d.price} gold for the ${d.item} (up to ${d.units} item(s)). Tell them to type 'buy ${d.item}' to take it.`,
        lowball: `Their offer of ${d.offer} gold for the ${d.item} is an insult. Refuse. The price stays ${d.base} gold. No discount.`
    };
    return head + lines[d.kind] + tail;
}

// ---------- price guard: catch any price the LLM invents ----------

const UNITS_W = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9 };
const TEENS_W = { ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19 };
const TENS_W = { twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90 };

function wordToNumber(w) {
    const parts = w.split(/[\s-]+/);
    if (parts.length === 2 && TENS_W[parts[0]] && UNITS_W[parts[1]]) return TENS_W[parts[0]] + UNITS_W[parts[1]];
    if (parts.length === 1) return TENS_W[w] || TEENS_W[w] || UNITS_W[w] || (w === "hundred" ? 100 : null);
    return null;
}

// numbers the reply attaches to gold / coins, as digits or words
function pricesIn(text) {
    const t = String(text || "").toLowerCase();
    const out = [];
    const money = "(?:gold|gp|coins?|pieces of gold)\\b";

    for (const m of t.matchAll(new RegExp(`(\\d+)\\s*${money}`, "g"))) out.push(+m[1]);

    const wordRe = "(?:(?:twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)(?:[\\s-](?:one|two|three|four|five|six|seven|eight|nine))?|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|one|two|three|four|five|six|seven|eight|nine|hundred)";
    for (const m of t.matchAll(new RegExp(`\\b(${wordRe})\\s+${money}`, "g"))) {
        const n = wordToNumber(m[1]);
        if (n) out.push(n);
    }
    return out;
}

// returns { ok, bad: [numbers] }
function priceGuard(reply, decision, context) {
    const allowed = new Set();
    const addMultiples = n => { for (let k = 1; k <= MAX_UNITS; k++) allowed.add(n * k); };

    Object.values(BASE).forEach(addMultiples);
    Object.values(SELL).forEach(addMultiples);

    if (decision.offer) allowed.add(decision.offer);
    if (decision.price) addMultiples(decision.price);

    const gold = /Gold:\s*(\d+)/.exec(context || "");
    if (gold) allowed.add(+gold[1]);

    const deal = /Active deal:\s*(?:potion|sword|shield) for (\d+) gold/i.exec(context || "");
    if (deal) addMultiples(+deal[1]);

    const bad = pricesIn(reply).filter(n => !allowed.has(n));
    return { ok: bad.length === 0, bad };
}

module.exports = {
    BASE, SELL, DEAL_TTL, findItem, parseOffer, decide, dealFor,
    describeForPrompt, pricesIn, priceGuard
};
