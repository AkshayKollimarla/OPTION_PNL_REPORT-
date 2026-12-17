// Opening a structure on Alpaca: the option legs, then the stock that stands
// in for the futures hedge.
//
// Separate from the Deribit engine on purpose. That one chases the mid,
// re-pricing every few seconds, and speaks in coin quantities and Deribit
// order states; none of it transfers. This is the plain version: rest at the
// touch, wait, go on.
//
// ORDER OF PLACEMENT IS THE SAFETY PROPERTY HERE. Longs are bought and filled
// before any short is sold. A short option with no long behind it is a naked
// short -- Alpaca may refuse it outright depending on the account's options
// level, and if it does fill, the position is briefly unhedged in the
// direction that has no limit on its loss. The hedge goes on last, once the
// options it is hedging actually exist.
//
// And it stops at the first failure, reporting everything already placed.
// A run that dies silently after filling the longs leaves real positions on a
// real account; what was done has to come back even when -- especially when
// -- the run did not finish.
//
// Paper or live is decided by the key alone: PK reaches paper-api, AK reaches
// api. There is no flag here to get wrong.

import { isAlpacaKey, occSymbol } from "./alpaca.js";

const PAPER = "https://paper-api.alpaca.markets";
const LIVE = "https://api.alpaca.markets";
const DATA = "https://data.alpaca.markets";

export const SHARES_PER_CONTRACT = 100;

const baseFor = (key) => (/^AK/i.test(String(key || "").trim()) ? LIVE : PAPER);

const num = (v) => {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

/** The default transport. Replaced in tests so no order ever leaves. */
async function httpJson(url, acct, init = {}) {
  const res = await fetch(url, {
    ...init,
    headers: {
      "APCA-API-KEY-ID": acct.api_key,
      "APCA-API-SECRET-KEY": acct.api_secret,
      "Content-Type": "application/json",
      Accept: "application/json",
      ...(init.headers || {}),
    },
    cache: "no-store",
  });
  const text = await res.text();
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch { /* not JSON */ }
  if (!res.ok) {
    throw new Error(body?.message || body?.error || `Alpaca ${res.status}: ${text.slice(0, 200)}`);
  }
  return body;
}

/**
 * How many contracts a stored quantity is.
 *
 * The book stores option quantities in SHARES, because that is what the
 * arithmetic needs -- prices are per share. Alpaca's order endpoint counts
 * CONTRACTS. A leg stored as 500 is five contracts, and sending 500 would
 * place a hundred times the position.
 *
 * A quantity that is not a whole number of contracts is refused rather than
 * rounded. There is no such order, and rounding one into existence would
 * place a size nobody chose.
 */
export function contractsOf(shares) {
  const n = num(shares);
  if (n === null || n === 0) return { error: "no quantity on this leg" };
  const contracts = Math.abs(n) / SHARES_PER_CONTRACT;
  if (!Number.isInteger(contracts)) {
    return { error: `${Math.abs(n)} shares is ${contracts} contracts, which cannot be ordered` };
  }
  if (contracts < 1) return { error: `${Math.abs(n)} shares is less than one contract` };
  return { contracts, side: n > 0 ? "buy" : "sell" };
}

/**
 * Group the legs into the orders that will actually be sent.
 *
 * A vertical is ONE order, not two. Alpaca takes a multi-leg options order
 * (order_class "mleg") priced at the NET of its legs, which is the whole point
 * here: the structure goes on at the spread the simulator showed, or it does
 * not go on. Placing the legs separately and hoping they add up to that net is
 * how a 1.10 spread becomes 1.35.
 *
 * Three documented constraints shape this:
 *
 *  - "MLeg orders that include an equity leg are not supported." So the stock
 *    hedge stays a separate order, placed after the options.
 *  - "an MLeg order is accepted only if all its legs are covered within the
 *    same MLeg order." A 1:1 vertical is covered. A 1:2 ratio is not -- one
 *    short has nothing behind it -- so an unequal pair is refused here rather
 *    than sent to be rejected, or worse, split into legs and leave a naked
 *    short on the account.
 *  - limit_price: "A positive value indicates a debit... A negative value
 *    signifies a credit." Which is exactly the sign the simulator's own net
 *    already carries, long premium less short premium. No conversion, and
 *    none should be added: a sign flip here sends a credit spread out as a
 *    debit at the same magnitude.
 *
 * @param legs [{ token, expiry, options_strike, option_type, opt_entry_qty, opt_entry_price }]
 */
export function planSpreads(legs) {
  const orders = [];
  const problems = [];

  for (const side of ["CALL", "PUT"]) {
    const ofSide = (legs || []).filter(
      (l) => String(l.option_type || "").toUpperCase() === side);
    if (!ofSide.length) continue;

    const built = [];
    let broken = false;
    for (const l of ofSide) {
      const label = `${side} ${l.options_strike ?? "?"}`;
      const symbol = occSymbol(l.token, l.expiry, l.options_strike, l.option_type);
      if (!symbol) { problems.push(`${label}: cannot build an option symbol from token/expiry/strike`); broken = true; continue; }
      const q = contractsOf(l.opt_entry_qty);
      if (q.error) { problems.push(`${label}: ${q.error}`); broken = true; continue; }
      const price = num(l.opt_entry_price);
      if (price === null) { problems.push(`${label}: no entry price, so there is no spread to work`); broken = true; continue; }
      if (price < 0) { problems.push(`${label}: entry price ${price} is negative`); broken = true; continue; }
      built.push({ label, symbol, price, ...q });
    }
    if (broken) continue;

    const longs = built.filter((b) => b.side === "buy");
    const shorts = built.filter((b) => b.side === "sell");

    if (longs.length === 1 && shorts.length === 1) {
      const [lo] = longs, [sh] = shorts;
      // Equal contracts, or it is a ratio spread with an uncovered short.
      if (lo.contracts !== sh.contracts) {
        problems.push(
          `${side} spread: ${lo.contracts} long against ${sh.contracts} short is a ratio spread. `
          + `Its extra short is not covered within the order, which Alpaca rejects. Size both legs the same.`);
        continue;
      }
      orders.push({
        kind: "spread",
        label: `${side} spread ${lo.label.split(" ")[1]}/${sh.label.split(" ")[1]}`,
        qty: lo.contracts,
        net: netOf(lo.price, sh.price),
        legs: [
          { symbol: lo.symbol, ratio_qty: "1", side: "buy", position_intent: "buy_to_open" },
          { symbol: sh.symbol, ratio_qty: "1", side: "sell", position_intent: "sell_to_open" },
        ],
      });
      continue;
    }

    // Not a vertical. A lone long is a plain order at its own price. A lone
    // short is naked -- not something to place on the strength of a guess
    // about the account's options level.
    if (longs.length === 1 && shorts.length === 0) {
      const [lo] = longs;
      orders.push({ kind: "single", label: lo.label, qty: lo.contracts,
                    symbol: lo.symbol, side: "buy", price: lo.price });
      continue;
    }
    if (shorts.length && !longs.length) {
      problems.push(`${side}: a short with no long behind it is a naked short. Not placed.`);
      continue;
    }
    problems.push(
      `${side}: ${longs.length} long and ${shorts.length} short legs is not a vertical, `
      + `and there is no single net price for it.`);
  }

  // Calls before puts, and the whole structure before the hedge. Each spread
  // is atomic at the venue, so there is no naked moment inside one.
  return { orders, problems };
}

/**
 * The net price of a vertical, in Alpaca's notation.
 *
 * Long premium less short premium: positive is a debit, negative a credit,
 * which is what the endpoint wants. Rounded to the venue's tick -- "Limit
 * price >=$1.00: Max Decimals = 2", "Limit price <$1.00: Max Decimals = 4" --
 * on the ABSOLUTE value, since a -0.45 credit is a sub-dollar price too.
 */
export function netOf(longPrice, shortPrice) {
  // Two penny prices do not subtract cleanly in binary: 1.8 - 0.7 is
  // 1.0999999999999999, which would be sent as a price nothing matches.
  const raw = Math.round((longPrice - shortPrice) * 1e6) / 1e6;
  const dp = Math.abs(raw) >= 1 ? 2 : 4;
  const f = 10 ** dp;
  return Math.round(raw * f) / f;
}

/** The hedge, as a stock order. fut_qty is already in shares. */
export function planHedge(token, futQty) {
  const n = num(futQty);
  if (n === null || n === 0) return null;
  const shares = Math.abs(n);
  if (!Number.isInteger(shares)) {
    return { error: `${shares} is not a whole number of shares` };
  }
  return {
    label: `${token} hedge`,
    symbol: String(token || "").toUpperCase(),
    qty: shares,                // shares, for an equity
    price: null,                // filled in from the book just before placing
    side: n > 0 ? "buy" : "sell",
    assetClass: "equity",
  };
}

/* ── the venue ──────────────────────────────────────── */

/**
 * The stock's two sides.
 *
 * iex FIRST, because it is real time. delayed_sip is the full market's NBBO
 * but fifteen minutes old, and a fifteen-minute-old bid is not a price to rest
 * a sell at: if the stock has fallen since, that bid is now above the market
 * and the order simply sits there. That is a coin flip on whether the hedge
 * goes on, which is not good enough for the order that makes the structure
 * safe.
 *
 * iex is one venue's book rather than the whole market's, so it can be wider
 * than the real touch -- which is why the price below crosses it rather than
 * joining it. delayed_sip remains the fallback for when iex returns nothing.
 */
async function stockQuote(acct, symbol, http) {
  for (const feed of ["iex", "delayed_sip"]) {
    const body = await http(
      `${DATA}/v2/stocks/${encodeURIComponent(symbol)}/quotes/latest?feed=${feed}`, acct)
      .catch(() => null);
    const q = body?.quote;
    const bid = num(q?.bp), ask = num(q?.ap);
    if (bid > 0 || ask > 0) return { bid, ask, feed };
  }
  return { bid: null, ask: null, feed: "none" };
}

async function quote(acct, item, http) {
  if (item.assetClass !== "option") return stockQuote(acct, item.symbol, http);
  const body = await http(
    `${DATA}/v1beta1/options/quotes/latest?symbols=${encodeURIComponent(item.symbol)}&feed=indicative`,
    acct);
  const q = body?.quotes?.[item.symbol];
  return { bid: num(q?.bp), ask: num(q?.ap) };
}

/**
 * What the hedge pays to get on.
 *
 * It CROSSES the touch rather than resting at it: buy above the ask, sell
 * below the bid, by a small margin. This is deliberate and it is the whole
 * lesson of the first live run -- the options filled and the stock did not,
 * which left the structure on and unhedged, the one state the hedge exists
 * to prevent.
 *
 * A hedge is not a trade that should wait for a good price. By the time it is
 * placed the options are already filled, so the delta is already live; saving
 * a cent a share on fifty shares is worth nothing against being naked. The
 * margin also covers a quote that is a little stale or a little wide, which
 * is what iex's single-venue book often is.
 *
 * It is a limit and not a market order on purpose: a market order on a thin
 * book has no floor at all, and `cap` here is the worst price this will
 * accept. Crossing by a quarter of a percent fills in any normal book and
 * still refuses a quote that is plainly broken.
 */
export function hedgeLimit(side, { bid, ask }, { slipBps = 25, maxSlipBps = 300 } = {}) {
  const touch = side === "buy" ? ask : bid;
  const other = side === "buy" ? bid : ask;
  if (!(touch > 0)) {
    return { error: `no ${side === "buy" ? "ask" : "bid"} for the stock, so there is no price to hedge at` };
  }
  // A book this wide is not a book to cross blind.
  if (other > 0) {
    const widthBps = ((Math.abs(ask - bid) / ((ask + bid) / 2)) * 10_000);
    if (widthBps > maxSlipBps) {
      return { error: `the stock is ${widthBps.toFixed(0)}bps wide (${bid}/${ask}); too wide to cross automatically` };
    }
  }
  const k = side === "buy" ? 1 + slipBps / 10_000 : 1 - slipBps / 10_000;
  const price = Math.round(touch * k * 100) / 100;
  if (!(price > 0)) return { error: `crossing ${touch} gave a non-positive price` };
  return { price, touch, crossedBy: Math.round(Math.abs(price - touch) * 100) / 100 };
}

/**
 * The request body for one of the three shapes.
 *
 * A spread is `order_class: "mleg"` with no top-level symbol -- the docs say
 * symbol is "required for all order classes except for mleg" -- and `qty` is
 * the number of SPREADS, each leg taking ratio_qty of it.
 */
export function orderBody(item) {
  if (item.kind === "spread") {
    return {
      order_class: "mleg",
      qty: String(item.qty),
      type: "limit",
      time_in_force: "day",
      limit_price: String(item.net),
      legs: item.legs,
    };
  }
  if (item.kind === "single") {
    return {
      symbol: item.symbol,
      qty: String(item.qty),
      side: item.side,
      type: "limit",
      time_in_force: "day",
      limit_price: String(item.price),
      position_intent: item.side === "buy" ? "buy_to_open" : "sell_to_open",
    };
  }
  // The hedge. An equity order, and the one order here whose price is NOT
  // taken from the simulator: the structure's prices are option premiums, and
  // the stock has no spread price to work. It rests at the touch.
  return {
    symbol: item.symbol,
    qty: String(item.qty),
    side: item.side,
    type: "limit",
    time_in_force: "day",
    limit_price: String(item.price),
  };
}

async function placeOne(acct, item, http) {
  const body = orderBody(item);
  const placed = await http(`${baseFor(acct.api_key)}/v2/orders`, acct, {
    method: "POST", body: JSON.stringify(body),
  });
  return { id: placed?.id || null, body };
}

const DONE = new Set(["filled", "canceled", "cancelled", "rejected", "expired", "done_for_day"]);

async function awaitFill(acct, orderId, http, { timeoutMs = 60_000, pollMs = 2000, sleep = wait, now = () => Date.now() } = {}) {
  const until = now() + timeoutMs;
  let last = null;
  while (now() < until) {
    last = await http(`${baseFor(acct.api_key)}/v2/orders/${orderId}`, acct);
    if (DONE.has(String(last?.status || ""))) return last;
    await sleep(pollMs);
  }
  return { ...(last || {}), status: "timeout" };
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Place the structure.
 *
 * Returns a step-by-step log whether it finishes or not. `ok` says the whole
 * structure went on; `placed` is what exists on the account either way, and
 * is the part that matters when ok is false.
 */
export async function executeAlpaca({ acct, legs, futToken, futQty }, opts = {}) {
  const http = opts.http || httpJson;
  const sleep = opts.sleep || wait;
  const log = [];
  const placed = [];
  const say = (step, detail) => { log.push({ step, ...detail }); };

  if (!isAlpacaKey(acct?.api_key)) {
    return { ok: false, error: "This account's key is not an Alpaca key.", log, placed };
  }
  const paper = !/^AK/i.test(String(acct.api_key).trim());
  say("venue", { paper, endpoint: baseFor(acct.api_key) });

  const { orders, problems } = planSpreads(legs);
  const hedge = planHedge(futToken, futQty);
  if (hedge?.error) problems.push(`hedge: ${hedge.error}`);

  // Nothing is placed until every order is known to be placeable. Finding the
  // put spread unorderable after the call spread has filled is the worst
  // outcome available, and it is entirely avoidable by checking first.
  if (problems.length) {
    return { ok: false, paper, error: `Nothing was placed. ${problems.join("; ")}`, log, placed };
  }
  if (!orders.length) {
    return { ok: false, paper, error: "Nothing was placed: no option legs to order.", log, placed };
  }

  const queue = [...orders, ...(hedge && !hedge.error ? [hedge] : [])];
  say("plan", { steps: queue.map((q) => (
    q.kind === "spread" ? `${q.label} x${q.qty} at net ${q.net} (${q.net < 0 ? "credit" : "debit"})`
                        : `${q.side} ${q.qty} ${q.symbol}`)) });

  for (const item of queue) {
    let order;
    try {
      // The hedge is the only order whose price is not already decided: the
      // option orders carry the simulator's net, the stock has no spread
      // price. Its touch is read now rather than at planning time, so it is
      // the price as it stands once the options are actually on.
      if (item.assetClass === "equity") {
        const q = await quote(acct, item, http);
        const t = hedgeLimit(item.side, q, opts);
        if (t.error) throw new Error(t.error);
        item.price = t.price;
        say("hedge-quote", { label: item.label, bid: q.bid, ask: q.ask, feed: q.feed,
                             limit: t.price, crossedBy: t.crossedBy });
      }
      order = await placeOne(acct, item, http);
    } catch (err) {
      return {
        ok: false,
        error: `${item.label}: ${err.message}`
          + (item.assetClass === "equity" && placed.length
             ? ` — THE OPTIONS ARE ON AND UNHEDGED. Place ${item.side} ${item.qty} ${item.symbol}`
               + ` on Alpaca yourself, or close the option legs.`
             : ""),
        paper, unhedged: item.assetClass === "equity" && placed.length > 0,
        stoppedBefore: item.label, log, placed,
      };
    }
    say("placed", { label: item.label, symbol: item.symbol, side: item.side,
                    qty: item.qty, net: item.net, limit: item.price,
                    kind: item.kind || "hedge", orderId: order.id });

    const final = await awaitFill(acct, order.id, http, { ...opts, sleep });
    const status = String(final?.status || "unknown");

    if (status === "filled") {
      placed.push({ label: item.label, symbol: item.symbol, side: item.side,
                    qty: item.qty, want: item.net ?? item.price,
                    avg: num(final.filled_avg_price) });
      say("filled", { label: item.label, avg: num(final.filled_avg_price) });
      continue;
    }

    // Not filled. The order is pulled rather than left resting: a run that
    // has stopped must not leave a live order behind that fills later with
    // nothing hedging it. A cancel can lose the race, so the status is read
    // again afterwards and a late fill is recorded as a fill.
    let cancelled = false;
    try {
      await http(`${baseFor(acct.api_key)}/v2/orders/${order.id}`, acct, { method: "DELETE" });
      cancelled = true;
    } catch { /* already terminal, checked next */ }

    const after = await http(`${baseFor(acct.api_key)}/v2/orders/${order.id}`, acct).catch(() => final);
    if (String(after?.status) === "filled") {
      placed.push({ label: item.label, symbol: item.symbol, side: item.side,
                    qty: item.qty, want: item.net ?? item.price,
                    avg: num(after.filled_avg_price) });
      say("filled", { label: item.label, avg: num(after.filled_avg_price), note: "filled while being cancelled" });
      continue;
    }

    say("stopped", { label: item.label, status, cancelled });
    return {
      ok: false,
      error: `${item.label} did not fill at ${item.net ?? item.price} (${status})`
        + `${cancelled ? " and was cancelled" : ""}. The price was not chased.`
        + (item.assetClass === "equity" && placed.length
           ? ` — THE OPTIONS ARE ON AND UNHEDGED. Place ${item.side} ${item.qty} ${item.symbol}`
             + ` on Alpaca yourself, or close the option legs.`
           : " Nothing further was placed."),
      paper, unhedged: item.assetClass === "equity" && placed.length > 0,
      stoppedAt: item.label, log, placed,
    };
  }

  return { ok: true, paper, log, placed };
}
