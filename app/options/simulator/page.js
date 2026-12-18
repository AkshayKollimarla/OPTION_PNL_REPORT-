"use client";

import { useState, useEffect, useRef, useMemo, useCallback, Suspense } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { computeDerived, strikeNumber } from "../../../lib/options-calculations";
import { expiryPnl, currentPnl } from "../../../lib/black-scholes";
import TokenSelect from "../../../components/TokenSelect";
import { DISTANCE_KEYS, distanceDecision } from "../../../lib/leg-distance";
import { spreadPrices, livePnl, futuresPnl } from "../../../lib/spread-price";
import { legKey } from "../../../lib/leg-key";
import OptionChainGrid from "../../../components/OptionChainGrid";
import SelectedLegsStrip from "../../../components/SelectedLegsStrip";
import { contractSize, toLots, toQuantity, US_EQUITY_CONTRACT, isAlpacaKey } from "../../../lib/contract-size";
import { moveWithin, insertByType, carriedOver, clearedForCoin, shouldSizePair, PAIRED } from "../../../lib/leg-order";

const RISK_FREE = 0.05;

const barInput = "w-full rounded border border-slate-200 bg-white px-2 py-1.5 text-[13px] text-slate-700 focus:border-blue-400 focus:outline-none";

const Field = ({ label, children }) => (
  <label className="block">
    <span className="mb-1 block text-[11px] font-semibold text-slate-600">{label}</span>
    {children}
  </label>
);

const EMPTY = {
  entry_date: "", token: "", investment: "",
  options_strike: "", expiry: "",
  opt_entry_qty: "", opt_entry_price: "", opt_exit_price: "", iv: "",
  opt_mid_price_raw: "",  // raw (BTC/ETH) mid price for maker limit orders
  fut_qty: "", fut_entry_price: "", fut_exit_price: "", fut_instrument_type: "inverse",
  fut_mid_price: "",      // USD mid price for futures maker limit orders
  upside_distance: "", down_distance: "", basket_distance: "", basket_loss: "",
  fut_pnl: "", opt_pnl: "",
  net_booked_pnl: "", market_making_pl: "", end_date: "", status: "open",
};

const LEG_OPTIONS = ["CALL LONG", "CALL SHORT", "PUT LONG", "PUT SHORT"];


// BTC/ETH have both an inverse perpetual (BTC-PERPETUAL) and a USDC-margined
// linear perpetual (BTC_USDC-PERPETUAL). Tokens that are already USDC-linear
// (SOL_USDC, XRP_USDC, ...) only have one form — futType is ignored for those.
function futuresHasBothTypes(token) {
  const coin = (token || "").toUpperCase().replace(/_USDC$|_USDT$/, "");
  return coin === "BTC" || coin === "ETH";
}
function buildFuturesInst(token, futType) {
  const t = (token || "ETH").toUpperCase();
  if (!futuresHasBothTypes(t)) return `${t}-PERPETUAL`;
  const coin = t.replace(/_USDC$|_USDT$/, "");
  return futType === "linear" ? `${coin}_USDC-PERPETUAL` : `${coin}-PERPETUAL`;
}

// Friendly label → Deribit currency code (SOL uses SOL_USDC on Deribit)
const LEG_STYLES = {
  "CALL LONG":  { badge: "bg-emerald-100 text-emerald-700 border-emerald-200", dot: "bg-emerald-500", txt: "text-emerald-700" },
  "CALL SHORT": { badge: "bg-orange-100  text-orange-700  border-orange-200",  dot: "bg-orange-500",  txt: "text-orange-700"  },
  "PUT LONG":   { badge: "bg-blue-100    text-blue-700    border-blue-200",    dot: "bg-blue-500",    txt: "text-blue-700"    },
  "PUT SHORT":  { badge: "bg-red-100     text-red-700     border-red-200",     dot: "bg-red-500",     txt: "text-red-700"     },
};

const n = (v) => Number(v) || 0;

// Show an option premium at the precision the instrument actually trades at.
// Deribit prices sit on a per-instrument tick grid — SOL_USDC options tick at
// 0.1, so a mark of 1.5488 is displayed as 1.5, not 1.5488, because no order
// can exist at the latter. Only applies to linear (USDC/USDT) instruments,
// where the quote currency is USD; on coin-margined options the tick governs
// the coin-denominated premium and says nothing about the converted USD
// figure, so those keep the generic 4dp.
function fmtOptPrice(value, ticker) {
  // A missing price is blank, never "0": Number(null) is 0, and a zero written
  // into the form reads as a real price and gets saved over the entry.
  if (value === null || value === undefined || value === "") return "";
  const n = Number(value);
  if (!Number.isFinite(n)) return "";
  // Alpaca prices are exact mids and are recorded as such — 20.795, not 20.80.
  // Only Deribit prices are snapped to the tick, where an off-tick mark is not
  // a price anyone can trade.
  if (ticker?.exact_price) return String(n);
  if (ticker?.is_linear && ticker?.tick_size > 0) {
    return n.toFixed(Math.max(0, -Math.floor(Math.log10(ticker.tick_size))));
  }
  return n.toFixed(4);
}

// ── Vertical-spread pricing rule ────────────────────────────────────────────
// A spread is judged by its NET premium as a percentage of the strike width,
// not by either leg's own price:
//
//     net = premium(expensive strike) − premium(cheap strike)
//     pct = net / |strikeA − strikeB|
//
// e.g. 75C at 5.00 against 85C at 2.50 is a net of 2.50 across a 10-wide
// spread = 25%. Paying more than that for a debit is overpaying for the same
// payoff; receiving less than that for a credit is underselling the same risk.
//
// TARGET is the fair level, and the hard band either side of it is where
// chasing stops: a debit is never paid above CAP, a credit never sold below
// FLOOR. The band is what stops the chase running away — not a tick count or
// a timer.
const SPREAD_TARGET_PCT = 0.25;
const SPREAD_BUY_CAP_PCT = 0.27;   // never pay more than this for a debit
const SPREAD_SELL_FLOOR_PCT = 0.23; // never sell a credit below this

// The furthest net this spread may trade at, in premium terms.
function spreadNetLimit(ctx) {
  return (ctx.isDebit ? SPREAD_BUY_CAP_PCT : SPREAD_SELL_FLOOR_PCT) * ctx.width;
}

// Clamp one leg's intended price so the PAIR still satisfies the rule.
//
// The constraint is symmetric: with net = expensive − cheap, a debit needs
// net <= limit and a credit needs net >= limit, so each leg's allowed price
// is bounded by whatever its partner is currently trading or quoting at.
// Returning the clamped price rather than refusing outright means the leg
// keeps working at the best price the rule permits instead of stalling.
function spreadBoundedPrice(ctx, role, proposed) {
  if (!ctx || !(ctx.width > 0)) return proposed;
  const partner = ctx.priceOf(role === "expensive" ? "cheap" : "expensive");
  if (partner == null || !(partner > 0)) return proposed; // partner unknown — no bound yet
  const limit = spreadNetLimit(ctx);
  if (ctx.isDebit) {
    return role === "expensive"
      ? Math.min(proposed, partner + limit)   // don't pay up beyond the cap
      : Math.max(proposed, partner - limit);  // don't sell the offset too cheap
  }
  return role === "expensive"
    ? Math.max(proposed, partner + limit)     // don't sell the credit too cheap
    : Math.min(proposed, partner - limit);    // don't pay up for the offset
}

// Build Deribit instrument name from parts
function buildDeribitInst(token, expiry, strike, optType) {
  if (!token || !expiry || !strike) return null;
  const MONTHS = ["JAN","FEB","MAR","APR","MAY","JUN","JUL","AUG","SEP","OCT","NOV","DEC"];
  const d = new Date(expiry + "T00:00:00Z");
  if (isNaN(d)) return null;
  // Deribit does NOT zero-pad single-digit days (BTC-1AUG26-..., not
  // BTC-01AUG26-...) — padding here builds a name Deribit doesn't recognize.
  const day = String(d.getUTCDate());
  const mon = MONTHS[d.getUTCMonth()];
  const yr  = String(d.getUTCFullYear()).slice(-2);
  return `${token.toUpperCase()}-${day}${mon}${yr}-${strike}-${optType === "CALL" ? "C" : "P"}`;
}

function applyLegType(form, legType) {
  const isCall  = legType.startsWith("CALL");
  const isShort = legType.endsWith("SHORT");
  const raw     = form.opt_entry_qty;
  let newQty    = raw;
  if (raw !== "" && !isNaN(Number(raw))) {
    const abs = Math.abs(Number(raw)) || "";
    newQty = abs === "" ? "" : isShort ? -abs : abs;
  }
  return { ...form, option_type: isCall ? "CALL" : "PUT", opt_entry_qty: String(newQty === "" ? "" : newQty) };
}

function detectLegType(trade) {
  const isCall  = (trade.option_type || "").toUpperCase() === "CALL";
  const isShort = Number(trade.opt_entry_qty) < 0;
  if (isCall  && !isShort) return "CALL LONG";
  if (isCall  &&  isShort) return "CALL SHORT";
  if (!isCall && !isShort) return "PUT LONG";
  return "PUT SHORT";
}

function toFormDate(d) {
  if (!d) return "";
  const s = String(d);
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const dt = new Date(s.replace(" ", "T"));
  if (isNaN(dt)) return "";
  return `${dt.getFullYear()}-${String(dt.getMonth()+1).padStart(2,"0")}-${String(dt.getDate()).padStart(2,"0")}`;
}

function tradeToForm(t) {
  return {
    entry_date:       toFormDate(t.entry_date)   || "",
    token:            t.token                    || "",
    investment:       t.investment               ?? "",
    options_strike:   t.options_strike           || "",
    expiry:           toFormDate(t.expiry)        || "",
    opt_entry_qty:    t.opt_entry_qty             ?? "",
    opt_entry_price:  t.opt_entry_price           ?? "",
    opt_exit_price:   t.opt_exit_price            ?? "",
    iv:               t.iv                         ?? "",
    fut_qty:              t.fut_qty                   ?? "",
    fut_entry_price:      t.fut_entry_price           ?? "",
    fut_exit_price:       t.fut_exit_price            ?? "",
    fut_instrument_type:  t.fut_instrument_type       || "inverse",
    upside_distance:  t.upside_distance           ?? "",
    down_distance:    t.down_distance             ?? "",
    basket_distance:  t.basket_distance           ?? "",
    basket_loss:      t.basket_loss               ?? "",
    fut_pnl:          t.fut_pnl                    ?? "",
    opt_pnl:          t.opt_pnl                    ?? "",
    net_booked_pnl:   t.net_booked_pnl            ?? "",
    market_making_pl: t.market_making_pl          ?? "",
    end_date:         toFormDate(t.end_date)      || "",
    status:           t.status                   || "open",
    option_type:      t.option_type              || "CALL",
  };
}

// Saved legs as the edit screen should show them: at the positions they were
// saved at, so reopening a strategy puts every card back where it was built.
// Each leg carries its card position in leg_index and the api returns the
// group in that order, so there is nothing left to work out here.
//
// Nothing is re-sorted here. An earlier version hoisted the CALL legs above the
// PUT legs, which was a patch over the real fault: the api was handing back the
// whole group newest-first, so a structure built calls-then-puts came back
// puts-first. With the order fixed at the source, sorting on top of it would
// only move cards again — and moving them changes which leg is the first card,
// the one that shows every field and seeds the others.
//
// Basket Distance and Basket Loss describe the structure, not a leg, and the
// book stores them on exactly one leg — Leg 1 in some strategies, a later leg
// in most. They are gathered onto Leg 1, which is the only card that shows
// them. The value moves rather than being copied, so the structure's MM loss is
// still counted exactly once.
function orderSavedLegs(members) {
  const ordered = [...members];
  const legs = ordered.map((t) => ({ type: detectLegType(t), form: tradeToForm(t) }));

  const empty = (v) => v === "" || v == null || Number(v) === 0;
  for (const key of ["basket_distance", "basket_loss"]) {
    if (!legs.length || !empty(legs[0].form[key])) continue;
    const donor = legs.find((l, i) => i > 0 && !empty(l.form[key]));
    if (!donor) continue;
    legs[0].form[key] = donor.form[key];
    donor.form[key] = "";
  }
  // The saved row's id travels ON the leg, not in a list beside it. A list
  // beside it is paired by position, and this screen now has three ways to
  // change a leg's position -- moving one, dropping one, and inserting a new
  // one above the puts. Each is a chance for the two to come apart, and when
  // they do the update loop writes one leg's strike and premium into another
  // leg's row rather than merely drawing them in the wrong order.
  for (let i = 0; i < legs.length; i++) legs[i].savedId = ordered[i].id;
  return { legs };
}

/**
 * Today, as a date input wants it.
 *
 * Built from the local parts rather than sliced off toISOString(), which is
 * UTC: for anyone east of Greenwich that reads back as yesterday for the
 * first hours of the day, and this app has been bitten by exactly that before
 * on a day count.
 */
function todayLocal() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

// A structure is almost always entered the day it is built, so the date comes
// filled in. A saved strategy overwrites it on load, so editing an old one
// still shows the day it was actually entered.
const makeLeg = (type = "CALL LONG") => ({
  type,
  // No saved row behind it until one is written. See orderSavedLegs.
  savedId: null,
  form: { ...EMPTY, entry_date: todayLocal(), option_type: type.startsWith("CALL") ? "CALL" : "PUT", iv: "" },
});

/* ── Main component ───────────────────────────────────── */

function SimulatorInner() {
  const router       = useRouter();
  const searchParams = useSearchParams();
  const editGroup    = searchParams.get("edit_group");
  const isEditMode   = !!editGroup;

  // The structure this book actually trades: a call spread over a put spread,
  // laid out long-then-short on each side. Starting here rather than at two
  // blank legs means the usual strategy is ready to fill in, and the card
  // order matches the order it is read in. A leg that is not wanted can be
  // removed, and Add Leg still appends a fifth.
  const DEFAULT_LEG_TYPES = ["CALL LONG", "CALL SHORT", "PUT LONG", "PUT SHORT"];
  const [legs,          setLegs]          = useState(() => DEFAULT_LEG_TYPES.map(makeLeg));
  // Saved legs the user has removed from the screen. Their rows still exist,
  // and Update is what actually deletes them -- removing a card is not on its
  // own a database change, so backing out of the page changes nothing.
  const [removedIds,    setRemovedIds]    = useState([]);
  const [loadErr,       setLoadErr]       = useState(null);
  const [saving,        setSaving]        = useState(false);
  const [saveMsg,       setSaveMsg]       = useState(null);
  const [saveErr,       setSaveErr]       = useState(null);
  const [accounts,      setAccounts]      = useState([]);
  const [selectedAcct,  setSelectedAcct]  = useState("");
  const [executing,     setExecuting]     = useState(false);
  const [executeResult, setExecuteResult] = useState(null);
  const [executeError,  setExecuteError]  = useState(null);
  const [alpacaRun,     setAlpacaRun]     = useState(null);

  // Smart per-leg entry engine (maker-chase options, market futures — same
  // policy as the single-strategy page — all legs placed in parallel).
  const [comboEntryPhase, setComboEntryPhase] = useState("idle"); // idle|running|done|error
  const [comboEntryLogs,  setComboEntryLogs]  = useState([]);
  const comboCancelRef      = useRef(false);
  const comboFilledLegsRef  = useRef([]);
  const comboGroupIdRef     = useRef(null);

  // Combo auto-close (server-side job spanning all legs, combined equity trigger)
  // How many days forward the Black-Scholes scenario is projected. 0 = today;
  // at expiry the model is dropped for the actual payoff, since there is no
  // time value left to price.
  const [bsDaysFwd, setBsDaysFwd] = useState(0);
  const [comboTargetPnl,        setComboTargetPnl]        = useState("");
  // 'coin' — track only the group's own coin equity (BTC/ETH), ignoring the
  // USDC/futures-hedge side entirely. 'combined' — whole account (coin +
  // USDC summed), the original behavior. Only meaningful for coin-margined
  // tokens. See app/options/add/page.js for the incident behind the default.
  const [comboMonitorMode,      setComboMonitorMode]      = useState("coin");
  const [comboAcJob,            setComboAcJob]            = useState(null); // { job, legs }
  const [comboAcStarting,       setComboAcStarting]       = useState(false);
  const [comboAcError,          setComboAcError]          = useState(null);
  const [comboAutoCloseAfterEntry, setComboAutoCloseAfterEntry] = useState(false);
  const comboAcTimerRef = useRef(null);

  // True once the closing figures have been edited here, which is the only
  // thing that may rewrite the booked total.
  const pnlTouchedRef = useRef(false);
  const [refreshingAll, setRefreshingAll] = useState(false);

  /**
   * Write the live market into every leg: option premium and IV from the
   * chain, the underlying once for the whole structure.
   *
   * This used to reach into each card through a ref and ask it to refresh
   * itself, which is why the cards had to stay mounted. The chain already
   * holds the same quotes -- it is the poll the grid draws from -- so Refresh
   * reads from there instead, and cannot disagree with the prices on screen.
   *
   * It overwrites a price that was clicked in the chain, deliberately:
   * pressing Refresh is the one unambiguous request for the live mid.
   */
  async function refreshAllLegs() {
    setRefreshingAll(true);
    try {
      const futPromise = selectedAcct && chainTokenRef.current
        ? fetch(`/api/market?account_id=${selectedAcct}&token=${encodeURIComponent(chainTokenRef.current)}&action=futures`)
            .then((r) => r.json()).catch(() => null)
        : Promise.resolve(null);

      const picks = legsRef.current.map((l) => {
        const [optType] = (l.type || "").split(" ");
        const strike = strikeNumber(l.form.options_strike);
        if (!(strike > 0) || !l.form.expiry) return null;
        const q = quoteRef.current(optType, strike, l.form.expiry);
        if (q) return { price: q.theor, iv: q.iv };
        // A leg on an expiry the chain is not showing still has a live mid in
        // the per-leg feed, but no IV with it.
        const mid = liveMidsRef.current?.[legKey({ token: l.form.token, expiry: l.form.expiry, strike, optType })]?.mid;
        return mid === undefined || mid === null ? null : { price: mid, iv: null };
      });

      const futJson = await futPromise;
      const fut = Number(futJson?.mark_price) || null;

      setLegs((prev) => prev.map((l, i) => {
        const u = picks[i];
        if (!u && !fut) return l;
        const form = { ...l.form };
        if (u?.price !== null && u?.price !== undefined) form.opt_entry_price = String(u.price);
        if (u?.iv !== null && u?.iv !== undefined) form.iv = String(Math.round(u.iv * 1000) / 10);
        if (fut) form.fut_entry_price = String(fut);
        return { ...l, form };
      }));
    } finally {
      setRefreshingAll(false);
    }
  }

  // Refresh is called from a click, so it reads these through refs rather
  // than closing over the values this render happened to have.
  const legsRef = useRef(legs);
  legsRef.current = legs;
  const liveMidsRef = useRef(null);
  const quoteRef = useRef(() => null);
  const chainTokenRef = useRef("");
  // The last coin the structure had, so an emptied structure still has a
  // chain to rebuild itself from. See chainToken below.
  const lastCoinRef = useRef("");
  // The futures mark last fetched, and the coin it was fetched for. Kept so a
  // leg created AFTER the coin was picked -- the first click back into an
  // emptied structure -- starts with the hedge price too, rather than only
  // the legs that happened to exist at the moment the answer came back.
  const futMarkRef = useRef({ coin: "", price: null });

  const deriveds = useMemo(() => legs.map((l) => computeDerived(l.form)), [legs]);

  // Cards render in the order they were added, full stop.
  //
  // They used to be grouped CALLs-first for tidiness, which meant a card
  // MOVED the moment its type changed: building leg 1 CALL LONG, leg 2 CALL
  // SHORT, leg 3 PUT LONG sent the third card to the bottom of the page as
  // soon as PUT was chosen, and the card under the cursor was suddenly a
  // different leg. Position is now stable while a structure is being built,
  // and matches execution order — the "Leg N" in the worker log is the Nth
  // card down the page.
  const legDisplayOrder = useMemo(() => legs.map((_, i) => i), [legs]);

  useEffect(() => {
    fetch("/api/accounts")
      .then(r => r.json())
      .then(d => {
        const list = d.accounts || [];
        setAccounts(list);
        // Restore last-used account from localStorage — but only for a NEW
        // strategy. In edit mode this must NOT run: it's a global "last used
        // across any strategy" value, so it would clobber the account this
        // specific group was actually saved with (the group-loading effect
        // below sets the real one). Whichever of these two effects resolves
        // last previously decided the account, causing every edit page to
        // show whatever account was most recently used anywhere.
        if (editGroup) return;
        const saved = typeof window !== "undefined" && localStorage.getItem("options_last_account");
        if (saved && list.some(a => String(a.id) === saved)) setSelectedAcct(saved);
        else if (list.length === 1) setSelectedAcct(String(list[0].id));
      })
      .catch(() => {});
  }, [editGroup]);

  useEffect(() => {
    if (!editGroup) return;
    fetch(`/api/options/trades?group_id=${encodeURIComponent(editGroup)}`)
      .then((r) => r.json())
      .then((j) => {
        if (j.error) throw new Error(j.error);
        const members = j.trades || [];
        if (!members.length) throw new Error("No legs found for this group.");
        const { legs: orderedLegs } = orderSavedLegs(members);
        setLegs(orderedLegs);
        setRemovedIds([]);
        // Judge this group's saved distances afresh -- opening a second
        // strategy without leaving the page must not inherit the first one's
        // verdict.
        distanceManualRef.current = { upside_distance: false, down_distance: false };
        distanceSeenRef.current   = { upside_distance: false, down_distance: false };
        // Restore the account this group was actually saved with.
        const savedAcctId = members[0]?.account_id;
        if (savedAcctId) setSelectedAcct(String(savedAcctId));
      })
      .catch((e) => setLoadErr(e.message));
  }, [editGroup]);

  // Resume polling if a combo auto-close job is already active for this group
  useEffect(() => {
    if (!editGroup) return;
    comboGroupIdRef.current = editGroup;
    fetch(`/api/auto-close-combo?group_id=${encodeURIComponent(editGroup)}`).then(r => r.json()).then(d => {
      const activeJob = (d.jobs || []).find(j => ["active", "closing"].includes(j.status));
      if (activeJob) {
        clearInterval(comboAcTimerRef.current);
        pollComboAcJob(activeJob.id);
        comboAcTimerRef.current = setInterval(() => pollComboAcJob(activeJob.id), 5000);
      }
    }).catch(() => {});
  }, [editGroup]);

  // Combined "Execute + Auto-Close" flow — the instant every leg's entry
  // finishes, immediately start the combo auto-close job (same rationale as
  // the single-strategy page: no gap for price/PnL to drift before the
  // initial collateral snapshot is taken).
  useEffect(() => {
    if (comboEntryPhase === "done" && comboAutoCloseAfterEntry) {
      setComboAutoCloseAfterEntry(false);
      startComboAutoClose(comboFilledLegsRef.current);
    }
    if (comboEntryPhase === "error" && comboAutoCloseAfterEntry) {
      setComboAutoCloseAfterEntry(false);
    }
  }, [comboEntryPhase, comboAutoCloseAfterEntry]);

  // Cleanup on unmount
  useEffect(() => { return () => clearInterval(comboAcTimerRef.current); }, []);

  /* ── Leg helpers ──────────────────────────────────── */

  /**
   * Drop a leg at any position, not just the next one.
   *
   * Clicking a chain fills whichever card of that type is free, so a
   * structure built out of order ends up with its calls and puts
   * interleaved. It is read in pairs -- the call spread, then the put
   * spread -- and reading it shuffled is work.
   *
   * The saved row id rides on the leg itself, so it follows wherever the leg
   * lands and there is no second list to keep in step. See orderSavedLegs.
   */
  function moveLeg(from, to) {
    setLegs((prev) => moveWithin(prev, from, to));
  }

  /**
   * The hedge price for a coin, written into the legs.
   *
   * Picking a coin clears the futures entry price with everything else that
   * belonged to the old one, and the right value is a lookup away -- so it is
   * looked up rather than left as a blank box to be filled in by hand from
   * another screen.
   *
   * Only ever from a deliberate coin change. It is never run on load and
   * never in edit mode: a saved structure's futures entry price is what the
   * hedge ACTUALLY went on at, and quietly replacing it with today's mark
   * would rewrite the position's cost basis and every figure drawn from it.
   *
   * The coin is checked again before the write. Two quick changes would
   * otherwise land the first coin's mark on the second coin's legs, which is
   * the sort of wrong number that looks entirely plausible.
   */
  async function fillFuturesPrice(coin) {
    if (!selectedAcct || !coin) return;
    try {
      const j = await fetch(
        `/api/market?account_id=${selectedAcct}&token=${encodeURIComponent(coin)}&action=futures`
      ).then((r) => r.json());
      const px = Number(j?.mark_price);
      if (!Number.isFinite(px) || px <= 0) return;

      futMarkRef.current = { coin, price: px };
      setLegs((prev) => (prev.length && prev[0].form.token === coin
        ? prev.map((l) => ({ ...l, form: { ...l.form, fut_entry_price: String(px) } }))
        : prev));
    } catch {
      // No mark, no write. The box stays empty and typable, which is what it
      // was before this ran.
    }
  }

  /** The hedge price for a leg being created, when one has been fetched. */
  function seedFutPrice(form) {
    const { coin, price } = futMarkRef.current;
    if (!price || !coin || form.token !== coin) return form;
    if (String(form.fut_entry_price ?? "").trim() !== "") return form;
    return { ...form, fut_entry_price: String(price) };
  }

  /**
   * Switching the structure to another coin.
   *
   * Everything on a leg belongs to the coin it was chosen under: the strike,
   * the premium, the expiry, the volatility, the price the hedge went on at.
   * None of it means anything against a different underlying -- an ETH
   * premium of 79.14 sitting on an AMD leg, a strike of 1820 on a coin
   * trading at 60 -- yet it all looks filled in, which is worse than blank.
   *
   * So the coin picker starts the legs again rather than editing them in
   * place. Outside edit mode that is the default four, blank: a six-leg
   * structure left over from the previous coin would otherwise still be
   * standing when the first strike of the new one is clicked, and the click
   * would land on one of its leftover cards.
   *
   * A SAVED strategy keeps its leg count and its rows. Those are paired by
   * position -- see moveLeg -- so dropping to four cards would leave the
   * fifth and sixth rows behind in the group with nothing on screen
   * representing them. Its legs are emptied where they stand instead, and
   * what the structure has actually booked is left alone.
   */
  function changeCoin(next) {
    const coin = String(next || "");
    const current = legs[masterLegIdx]?.form.token || "";
    if (!coin || coin === current) return;

    // Only ask when there is something to lose. Picking the coin on a blank
    // page is the ordinary case and should not cost a decision.
    const built = legs.some((l) =>
      strikeNumber(l.form.options_strike) > 0 ||
      String(l.form.opt_entry_price ?? "").trim() !== "");
    if ((built || isEditMode) && !window.confirm(
      `Switch to ${coin}? The legs below are cleared — their strikes, premiums and expiry belong to ${current || "the coin now showing"}.`
    )) return;

    // A distance the user had taken over was taken over for the old coin.
    // These are absolute prices, not ratios, so the verdict cannot carry.
    distanceManualRef.current = { upside_distance: false, down_distance: false };
    distanceSeenRef.current   = { upside_distance: false, down_distance: false };

    setLegs((prev) => {
      const keep = carriedOver(prev[masterLegIdx]?.form);

      if (isEditMode) {
        // overrides recorded which fields had been taken off the first
        // card's lead. Every one of them has just been cleared.
        return prev.map((l) => ({
          ...l,
          overrides: {},
          form: { ...clearedForCoin(l.form, coin, EMPTY), ...keep },
        }));
      }

      return DEFAULT_LEG_TYPES.map((t) => {
        const leg = makeLeg(t);
        leg.form = { ...leg.form, ...keep, token: coin };
        return leg;
      });
    });

    // Let the new coin's chain choose its own front expiry rather than
    // hunting for one the old coin happened to share.
    setChainExpiry("");

    // A saved structure's recorded hedge price is what it actually went on
    // at, so it is never replaced with today's mark.
    futMarkRef.current = { coin: "", price: null };
    if (!isEditMode) fillFuturesPrice(coin);
  }

  // A new leg starts out following the first card's distances, same as any
  // other non-overridden leg — otherwise it would be the one card sitting at
  // blank while the rest share a value.
  function addLeg() {
    setLegs((prev) => {
      const leg    = makeLeg("CALL LONG");
      const master = prev[masterLegIdx];
      if (master) for (const k of SYNCED_KEYS) leg.form[k] = syncedValueFor(k, master.form[k] ?? "", leg.type);
      // With no cards left there is no first card to copy the coin from, and
      // a leg with no coin cannot be priced. The chain still knows it.
      if (!leg.form.token) leg.form.token = chainTokenRef.current || "";
      leg.form = seedFutPrice(leg.form);
      // A call belongs above the puts, even when it is being added last.
      return insertByType(prev, leg);
    });
  }

  /**
   * Drop a leg from the structure.
   *
   * Any of them, down to none. This used to stop at two, on the reasoning
   * that a single leg is a single strategy and belongs on the Add Strategy
   * page -- but the rule bit hardest where it was least wanted: clearing a
   * structure out to rebuild it left two legs standing that could not be
   * removed, and the next chain click landed on one of them.
   *
   * The empty state is a real one: the strip says to click a price in the
   * chain, and the chain is still there to click, because the coin is held
   * beside the legs rather than read off the first of them.
   */
  function removeLeg(idx) {
    // A card backed by a saved row has to be deleted, not just dropped from
    // the screen. Update used to write only the legs still showing, so the
    // removed row stayed in the group and the leg reappeared the next time the
    // strategy was opened -- and went on counting towards its booked PnL.
    const savedId = legs[idx]?.savedId;
    if (savedId) setRemovedIds((prev) => (prev.includes(savedId) ? prev : [...prev, savedId]));
    setLegs((prev) => prev.filter((_, i) => i !== idx));
  }

  function changeLegType(idx, type) {
    setLegs((prev) => prev.map((l, i) =>
      i === idx ? { ...l, type, form: applyLegType(l.form, type) } : l
    ));
  }

  // Distances are almost always the same across every leg of one structure,
  // so the first card acts as the source and the rest follow it. A leg that
  // gets its own value edited directly is flagged as overridden and stops
  // following, so a deliberate per-leg number is never silently overwritten
  // by a later edit to the first card.
  //
  // "First card" is the top card on screen, which is now simply legs[0] —
  // cards are no longer reordered by type, so screen position and array order
  // are the same thing.
  // entry_date and expiry are properties of the STRUCTURE, not of any one
  // leg — every leg of a combined strategy is opened the same day against the
  // same expiry — so they follow the first card too. Both copy verbatim; only
  // opt_entry_qty needs a per-leg transform (see syncedValueFor).
  // Every leg of one structure normally shares the same coin, entry date and
  // expiry — only strike and direction differ — so the first card drives those
  // too. After a token lands on the other legs, each card's own chain effect
  // reloads its expiry list; since they all now hold the same token they
  // settle on the same chain.
  // status and end_date sync too: legs of one structure are opened and closed
  // together, so marking the first card closed on a given date should carry
  // across rather than leaving the rest showing open.
  const SYNCED_KEYS  = ["upside_distance", "down_distance", "opt_entry_qty", "entry_date", "expiry", "token", "status", "end_date", "fut_entry_price"];
  // Changing either of these invalidates a strike picked under the old chain —
  // a strike listed for one expiry often doesn't exist in another, and would
  // otherwise build an instrument name Deribit rejects. The first card already
  // clears its own strike on these edits; followers must do the same.
  const STRIKE_INVALIDATING = ["expiry", "token"];
  // Defaulted rather than left undefined: every leg can now be deleted, and
  // `undefined === undefined` is true, which would make setLegField treat
  // every leg as the first card on an empty structure.
  const masterLegIdx = legDisplayOrder[0] ?? 0;

  // Distances follow the short strikes -- see lib/leg-distance.js for the rule
  // and why. These two carry the verdicts across renders: which field a person
  // has taken over, and which has already been judged once on open.
  const distanceManualRef = useRef({ upside_distance: false, down_distance: false });
  const distanceSeenRef   = useRef({ upside_distance: false, down_distance: false });

  // Quantity propagates by MAGNITUDE, with each leg supplying its own sign:
  // this app encodes direction in the sign of opt_entry_qty (short = negative,
  // as applyLegType already enforces on a type change). Copying the raw value
  // across would turn every leg into the same direction as the first card and
  // silently invert half the structure. So 1000 on a long card becomes -1000
  // on the short legs. Distances carry no direction and copy verbatim.
  function syncedValueFor(key, value, legType) {
    if (key !== "opt_entry_qty") return value;
    if (value === "" || value == null) return value;
    const n = Math.abs(Number(value));
    if (!Number.isFinite(n)) return value;
    return String((legType || "").endsWith("SHORT") ? -n : n);
  }

  function setLegField(idx, key, value, opts = {}) {
    const synced = SYNCED_KEYS.includes(key);
    // opts.auto marks the write that came from the strikes themselves. Anything
    // else is a person typing, which takes the field over -- or, when they
    // empty it, hands it back.
    if (DISTANCE_KEYS.includes(key) && !opts.auto) {
      distanceManualRef.current[key] = String(value ?? "").trim() !== "";
      distanceSeenRef.current[key] = true;
    }
    // Only the FIRST card sizes other legs, and only while they are still
    // following it. A quantity typed on any other card is that card's own and
    // moves nothing else: the legs start equal because the first card seeded
    // them, and from there each is sized independently -- 2 / 2 out of the
    // box, but 1.7 against 2 the moment a card is set by hand. Pairing the
    // two halves of a spread was tried and pulled: it left a put leg unable
    // to hold a size of its own, which is the whole point of typing one in.
    setLegs((prev) => {
      return prev.map((l, i) => {
        if (i === idx) {
          // A typed quantity takes the card's own direction. Direction lives in
          // the sign here — applyLegType already enforces that when the type
          // dropdown changes — so typing 300 into a SHORT card has to mean
          // -300. Without this the result depended on which card was touched:
          // sizing from the long leg signed its pair correctly, sizing from
          // the short leg left that card positive and the structure reading as
          // two long legs.
          const own = key === "opt_entry_qty" ? syncedValueFor(key, value, l.type) : value;
          const next = { ...l, form: { ...l.form, [key]: own } };
          if (synced && idx !== masterLegIdx) {
            next.overrides = { ...(l.overrides || {}), [key]: true };
          }
          return next;
        }
        // Typing a quantity on one half of a spread sizes the other half.
        // Card 0 already seeds every leg, so this is for the cards below it:
        // a size typed into PUT LONG now reaches PUT SHORT, which is how the
        // calls have always behaved by virtue of the call long BEING card 0.
        //
        // This was tried once and pulled, because it left a leg unable to
        // hold a size of its own. What makes it hold now is that the mark
        // records HOW the size got there: carried in from the pair, or typed
        // in. Card 0 stops at either, so a side sized on purpose is not reset
        // from above; only a typed one stops the partner. Type 2 into PUT
        // LONG and both put legs read 2, then 4 and both read 4; type 1.7
        // into PUT SHORT and it stays 1.7 however the long is changed after.
        if (shouldSizePair({ key, typedIdx: idx, otherIdx: i, masterIdx: masterLegIdx,
                             typedType: prev[idx]?.type, otherType: l.type,
                             otherOverrides: l.overrides })) {
          return {
            ...l,
            form: { ...l.form, [key]: syncedValueFor(key, value, l.type) },
            // Marked as sized BY ITS PAIR, not by hand. That still stops
            // card 0 resizing this half -- a side sized on purpose should not
            // be reset by editing the call leg above it -- while leaving its
            // partner free to revise it, which a plain `true` did not: it made
            // the second edit of a pair do nothing.
            overrides: { ...(l.overrides || {}), [key]: PAIRED },
          };
        }
        if (synced && idx === masterLegIdx && !(l.overrides || {})[key]) {
          const patch = { [key]: syncedValueFor(key, value, l.type) };
          if (STRIKE_INVALIDATING.includes(key)) {
            // A token change always clears the strike — it belongs to another
            // underlying. An expiry change keeps it when the new expiry lists it.
            const valid = key === "expiry" ? opts.validStrikes : null;
            const keep = Array.isArray(valid) && valid.some((v) => Number(v) === Number(l.form.options_strike));
            if (!keep) patch.options_strike = "";
          }
          return { ...l, form: { ...l.form, ...patch } };
        }
        return l;
      });
    });
  }

  // Upside distance is how far the call is sold above the futures price, down
  // distance how far the put is sold below it: at futures 2700, a call short at
  // 2850 is 150 up and a put short at 2550 is 150 down. Rounded to one decimal,
  // which is as fine as these are read.
  //
  // Written onto the first card, so the other legs pick it up through the same
  // path as any other shared field. Re-running after that write is harmless:
  // the field then already holds the computed value and nothing is written, so
  // this settles in one pass rather than looping.
  useEffect(() => {
    const master = legs[masterLegIdx];
    if (!master) return;
    const strikeOf = (side) => legs.find((l) => l.type === `${side} SHORT`)?.form?.options_strike ?? null;

    const { writes, manual, seen } = distanceDecision({
      futEntryPrice:   master.form.fut_entry_price,
      callShortStrike: strikeOf("CALL"),
      putShortStrike:  strikeOf("PUT"),
      shown:  master.form,
      manual: distanceManualRef.current,
      seen:   distanceSeenRef.current,
    });
    distanceManualRef.current = manual;
    distanceSeenRef.current   = seen;
    // Written onto the first card, so the other legs pick it up through the
    // same path as any other shared field.
    for (const [key, value] of Object.entries(writes)) {
      setLegField(masterLegIdx, key, value, { auto: true });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [legs, masterLegIdx]);

  // What each side of the structure cost to open -- long premium less short
  // premium. See lib/spread-price.js.
  // A price, not a sum of money: the sign goes outside the $ so a credit
  // spread reads -$3.175 rather than $-3.175.
  const px = (v) => {
    const n = Number(v);
    if (v === null || v === undefined || v === "" || !Number.isFinite(n)) return "—";
    return (n < 0 ? "-" : "") + fmtOpt(Math.abs(n));
  };

  // The price the hedge was put on at, when every leg carrying one agrees.
  // They normally do, since the later cards follow the first; where a leg was
  // overridden by hand there is no single entry to show.
  const futEntryShown = (() => {
    const ps = legs.filter((l) => Number(l.form.fut_qty) !== 0)
      .map((l) => Number(l.form.fut_entry_price)).filter((n) => Number.isFinite(n) && n > 0);
    return ps.length && ps.every((p) => p === ps[0]) ? ps[0] : null;
  })();

  /* ── Chain picker ─────────────────────────────────────
     The structure is built by clicking prices rather than typing contracts.
     One chain for the whole structure, because every leg of one shares a
     token -- which is also why the token comes off the first card rather than
     being a control of its own. */
  // The coin normally comes off the first card. It is remembered beside them
  // as well, because every leg can now be deleted: read off the cards alone,
  // emptying the structure would empty the coin, the chain would have nothing
  // to load, and there would be no price left to click to build it back --
  // the one moment the chain is needed most.
  const legToken = legs[masterLegIdx]?.form.token || legs[0]?.form.token || "";
  if (legToken) lastCoinRef.current = legToken;
  const chainToken = legToken || lastCoinRef.current;
  const [chainExpiry, setChainExpiry] = useState("");
  const [chainExpiries, setChainExpiries] = useState([]);

  useEffect(() => {
    if (!selectedAcct || !chainToken) { setChainExpiries([]); return undefined; }
    let stopped = false;
    (async () => {
      try {
        const res = await fetch(`/api/market?account_id=${selectedAcct}&token=${encodeURIComponent(chainToken)}&action=chain`);
        const j = await res.json();
        if (stopped) return;
        const list = (j.expiries || []).map((e) => ({ date: e.date, label: e.label || e.date }));
        setChainExpiries(list);
        // Keep the expiry already being looked at if the new chain still has
        // it; otherwise fall in behind whatever the legs are set to.
        setChainExpiry((cur) => (cur && list.some((e) => e.date === cur))
          ? cur
          : (legs.find((l) => l.form.expiry)?.form.expiry || list[0]?.date || ""));
      } catch {
        if (!stopped) setChainExpiries([]);
      }
    })();
    return () => { stopped = true; };
    // legs deliberately absent: this reloads on a change of chain, not on
    // every edit to a leg sitting under it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedAcct, chainToken]);

  // What the chain should show as already taken. Derived from the legs rather
  // than tracked beside them, so the two cannot drift apart.
  // The last chain payload, kept so the legs can read their IV and premium
  // off the same quotes the grid is showing. The IV column used to read a
  // saved form field, which only ever changed when the per-leg Refresh button
  // was pressed -- so it sat blank on any leg nobody had refreshed.
  const [chainQuotes, setChainQuotes] = useState(null);
  const quoteOf = useCallback((optType, strike) => {
    const row = chainQuotes?.rows?.find((r) => Number(r.strike) === Number(strike));
    return (optType === "CALL" ? row?.call : row?.put) || null;
  }, [chainQuotes]);

  // The strikes listed for the expiry the chain is showing, for the picker on
  // each leg. Keyed off the strikes themselves rather than the payload: the
  // chain repolls every two seconds and a fresh array each time would rebuild
  // the dropdown under the cursor, closing it as it was being used. Strikes
  // are added intraday but rarely, so the identity holds all session.
  const strikeKey = (chainQuotes?.rows || []).map((r) => r.strike).join(",");
  const chainStrikes = useMemo(
    () => (strikeKey ? strikeKey.split(",").map(Number).filter(Number.isFinite) : []),
    [strikeKey]);

  // What one unit in the Size box is worth. A US equity option contract is 100
  // shares, so 1 means one contract and 2 means two. A Deribit leg is sized in
  // the coin itself and stays 1 for 1 -- multiplying that by a hundred would
  // record a position a hundred times the real one.
  //
  // Two sources, in that order. The chain payload's venue is decided on the
  // server from the actual credential, so it is the one to trust when it is
  // there; the account's own key id is the fallback, which is what edit mode
  // has before a chain has loaded for the structure's expiry. Either way it is
  // the credential that decides, never the exchange column -- that is a
  // reporting label, and the US equity account is deliberately labelled
  // "hyperliquid" so its strategies group with the bot entries they hedge.
  //
  // Falling back to 1 is the safe way round: a number is taken at face value
  // rather than silently multiplied by a hundred. The strip says which it is,
  // so an unmultiplied size is visible rather than quietly wrong.
  const lotSize = useMemo(() => {
    if (chainQuotes?.venue === "alpaca") return US_EQUITY_CONTRACT;
    if (chainQuotes?.venue === "deribit") return 1;
    return contractSize(accounts.find((a) => String(a.id) === String(selectedAcct)));
  }, [chainQuotes?.venue, accounts, selectedAcct]);

  // Which venue the Execute button will talk to. Decided by the credential --
  // the exchange column is a reporting label and the US equity account is
  // deliberately labelled "hyperliquid", so reading it here would send stock
  // orders to Deribit.
  const alpacaAcct = useMemo(
    () => isAlpacaKey(accounts.find((a) => String(a.id) === String(selectedAcct))?.api_key),
    [accounts, selectedAcct]);

  chainTokenRef.current = chainToken;
  quoteRef.current = (optType, strike, expiry) =>
    (chainQuotes?.expiry === expiry ? quoteOf(optType, strike) : null);

  const picked = useMemo(() => legs.map((l) => {
    const [optType, side] = (l.type || "").split(" ");
    return { optType, side, strike: strikeNumber(l.form.options_strike), expiry: l.form.expiry };
  }).filter((p) => p.strike > 0 && p.expiry), [legs]);

  /**
   * A click in the chain lands on the card for that leg type: the first one
   * of that type still empty, or a new card when they are all taken.
   *
   * Clicking the same contract again takes it back off. The card stays and is
   * emptied rather than being deleted -- a four-card structure losing a card
   * to a mis-click would be a worse outcome than an empty one.
   */
  function pickFromChain({ optType, side, strike, expiry, price }) {
    const type = `${optType} ${side}`;
    setLegs((prev) => {
      const same = (l) => l.type === type
        && Number(strikeNumber(l.form.options_strike)) === Number(strike)
        && l.form.expiry === expiry;
      const match = prev.findIndex(same);
      if (match >= 0) {
        return prev.map((l, i) => i === match
          ? { ...l, form: { ...l.form, options_strike: "", opt_entry_price: "" } }
          : l);
      }
      const fill = (l) => {
        // Unsized legs get one lot, signed by direction. A leg carrying a
        // contract and no quantity is not a position, and leaving it blank
        // makes every figure below read zero for a structure that looks set.
        const hasQty = String(l.form.opt_entry_qty ?? "").trim() !== "" && Number(l.form.opt_entry_qty) !== 0;
        // One LOT, which on a US equity option is a hundred shares. This was a
        // literal 1, so clicking a strike put on a single share.
        const qty = hasQty ? l.form.opt_entry_qty : String(side === "SHORT" ? -lotSize : lotSize);
        return {
          ...l,
          form: {
            ...l.form,
            token: chainToken || l.form.token,
            expiry,
            options_strike: String(strike),
            opt_entry_qty: String(qty),
            // A contract with no price on that side is still a contract worth
            // putting on the card; it just arrives without a fill.
            opt_entry_price: price === null || price === undefined ? l.form.opt_entry_price : String(price),
          },
        };
      };
      const free = prev.findIndex((l) => l.type === type && !strikeNumber(l.form.options_strike));
      if (free >= 0) return prev.map((l, i) => (i === free ? fill(l) : l));

      const leg = makeLeg(type);
      const master = prev[masterLegIdx];
      if (master) for (const k of SYNCED_KEYS) leg.form[k] = syncedValueFor(k, master.form[k] ?? "", type);
      const made = fill(leg);
      made.form = seedFutPrice(made.form);
      // Calls above puts, whichever order they were clicked in. Appending
      // meant a put picked first stayed above every call for good.
      return insertByType(prev, made);
    });
  }

  // Two figures added, each already rounded: without this the sum carries a
  // binary tail the parts do not show.
  const exactMoney = (v) => Math.round(v * 1e6) / 1e6;

  const spreads = useMemo(() => spreadPrices(legs), [legs]);

  // Live mids for every leg, refreshed on a timer, so an OPEN structure shows
  // what it is worth now rather than what it was worth when it was entered.
  const [liveMids, setLiveMids] = useState(null);
  const [liveFut, setLiveFut] = useState(null);
  const [liveAt, setLiveAt] = useState(null);
  const [liveErr, setLiveErr] = useState(null);
  liveMidsRef.current = liveMids;

  // The strip under the chain: one line per leg, with the live mid it is
  // being marked against.
  const stripLegs = useMemo(() => legs.map((l, i) => {
    const [optType, side] = (l.type || "").split(" ");
    const strike = strikeNumber(l.form.options_strike);
    const qty = Number(l.form.opt_entry_qty);
    const entry = Number(l.form.opt_entry_price);
    const q = strike > 0 ? quoteOf(optType, strike) : null;
    // The live mid, from whichever feed has it. The chain covers the expiry on
    // screen; liveMids covers the legs of an open structure, which may sit on
    // an expiry the chain is not currently showing.
    const mid = (strike > 0 && l.form.expiry && liveMids
      ? (liveMids[legKey({ token: l.form.token, expiry: l.form.expiry, strike, optType })]?.mid ?? null)
      : null) ?? q?.theor ?? null;
    const savedIv = Number(l.form.iv);
    // An empty box is not a zero. Number("") is 0 and Number.isFinite(0) is
    // true, which made every blank leg report a confident P&L of $0.00.
    const mmRaw = l.form.market_making_pl;
    const hasMm = String(mmRaw ?? "").trim() !== "" && Number.isFinite(Number(mmRaw));
    const mm = hasMm ? Number(mmRaw) : 0;
    const optPnl = mid === null || !Number.isFinite(entry) || !Number.isFinite(qty) || !qty
      ? null : (mid - entry) * qty;
    return {
      key: i,
      strike: l.form.options_strike || "",
      optType, side,
      expiry: l.form.expiry || "",
      // Every strike on the chain, so a leg can be walked up or down without
      // knowing what is listed. Offered only where the leg sits on the expiry
      // the chain is showing -- anywhere else there is nothing to offer and
      // the box stays typable.
      choices: l.form.expiry && chainQuotes?.expiry === l.form.expiry ? chainStrikes : [],
      // Shown in contracts; the form underneath keeps shares.
      size: l.form.opt_entry_qty === "" ? "" : (toLots(Math.abs(qty), lotSize) || ""),
      price: l.form.opt_entry_price ?? "",
      exit: l.form.opt_exit_price ?? "",
      mm: l.form.market_making_pl ?? "",
      // Live off the chain where the contract is on it, falling back to the
      // leg's own saved figure.
      iv: q?.iv ?? (Number.isFinite(savedIv) && savedIv > 0 ? savedIv / 100 : null),
      // Marked against the live mid -- the same number the PnL cards above are
      // worked from, so a leg's line and the structure's total cannot tell
      // different stories -- with the market-making figure carried in, since
      // that is money the leg made or lost too.
      pnl: optPnl === null && !hasMm ? null
        : Math.round(((optPnl || 0) + mm) * 1e6) / 1e6,
    };
  }), [legs, liveMids, quoteOf, lotSize, chainStrikes, chainQuotes?.expiry]);

  // The two closing figures, which are the only inputs that may move the
  // booked total.
  const closingPnl = (key) => ({
    value: legs[masterLegIdx]?.form[key] ?? "",
    onChange: (e) => { pnlTouchedRef.current = true; setLegField(masterLegIdx, key, e.target.value); },
  });

  // Fields that belong to the structure rather than to a leg. They are
  // written to the first card, which every other leg follows.
  const shared = (key) => ({
    value: legs[masterLegIdx]?.form[key] ?? "",
    onChange: (e) => setLegField(masterLegIdx, key, e.target.value),
  });

  /**
   * Booked PnL is the two halves added, never a third figure to type.
   *
   * The leg cards used to compute it and show it read-only; deleting them took
   * the effect with them and left the box editable and empty, so a closed
   * structure booked nothing unless someone filled it in -- and the monthly
   * log, which reports what was booked, showed zero for it.
   *
   * Market-making PL is deliberately not part of this. It is the grid bot's
   * own contribution, reported on the bot side, and adding it here counted it
   * twice in every combined figure.
   */
  useEffect(() => {
    // Only ever in response to someone typing in those two boxes. Loading a
    // strategy also changes them -- from blank to whatever was saved -- and
    // recomputing then would rewrite the book rather than report it. Eighteen
    // closed structures carry a booked figure with both halves never filled
    // in (HOOD-8THJULY books 714 against no recorded halves); opening one of
    // those would have zeroed it.
    if (!pnlTouchedRef.current) return;
    const form = legs[masterLegIdx]?.form;
    if (!form) return;
    if (form.fut_pnl === "" && form.opt_pnl === "") {
      if (form.net_booked_pnl !== "") setLegField(masterLegIdx, "net_booked_pnl", "");
      return;
    }
    // To the cent: 1519.4 + -1110 is 409.40000000000003 in binary, and that
    // is what would be written to the book.
    const computed = Math.round((n(form.fut_pnl) + n(form.opt_pnl)) * 100) / 100;
    if (String(computed) !== String(form.net_booked_pnl)) {
      setLegField(masterLegIdx, "net_booked_pnl", String(computed));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [legs[masterLegIdx]?.form.fut_pnl, legs[masterLegIdx]?.form.opt_pnl, masterLegIdx]);

  /**
   * Closing a structure is what gives it an end date, so changing the status
   * sets one rather than leaving it to be typed. Reopening clears it again:
   * an open structure has not ended, and a leftover date would be read as
   * though it had.
   */
  function setStatus(value) {
    setLegField(masterLegIdx, "status", value);
    setLegField(masterLegIdx, "end_date", value === "closed" ? todayLocal() : "");
  }

  function stripChange(idx, field, value) {
    // A strike chosen from the picker brings its price with it. Picking a
    // contract is picking what it costs, and leaving the old strike's premium
    // sitting under a new strike would be a P&L computed against a price that
    // was never on offer.
    //
    // The side decides which half of the book fills it, the same way a click
    // in the chain does: a long buys at the ask, a short sells at the bid.
    // Only the picker does this -- a strike typed into the fallback box
    // leaves the price alone, as it always has.
    if (field === "strikePick") {
      setLegField(idx, "options_strike", value);
      const [optType, side] = (legs[idx]?.type || "").split(" ");
      const q = quoteOf(optType, Number(value));
      const px = side === "SHORT" ? q?.bid : q?.ask;
      // No price on that side is not a price of zero: the strike moves and
      // the premium is left to be filled in.
      if (px !== null && px !== undefined) setLegField(idx, "opt_entry_price", String(px));
      if (q?.iv !== null && q?.iv !== undefined) setLegField(idx, "iv", String(Math.round(q.iv * 1000) / 10));
      return;
    }
    if (field === "price") return setLegField(idx, "opt_entry_price", value);
    if (field === "exit") return setLegField(idx, "opt_exit_price", value);
    if (field === "mm") return setLegField(idx, "market_making_pl", value);
    if (field === "strike") return setLegField(idx, "options_strike", value);
    // Size is typed unsigned and in contracts; the sign is the leg's
    // direction and belongs to the type, and the hundred is the contract --
    // neither is something anyone should have to key in.
    const shares = toQuantity(value, lotSize);
    const abs = Math.abs(Number(shares));
    const signed = shares === "" || !Number.isFinite(abs) ? ""
      : String(legs[idx]?.type?.endsWith("SHORT") ? -abs : abs);
    return setLegField(idx, "opt_entry_qty", signed);
  }


  // Only while something is actually open: a closed structure has no live
  // value, and a half-built one has no contracts to ask about.
  const isOpen = legs.some((l) => String(l.form.status || "open").toLowerCase() === "open");
  const liveLegs = useMemo(() => legs
    .map((l) => ({
      token: l.form.token,
      expiry: l.form.expiry,
      strike: strikeNumber(l.form.options_strike),
      optType: (l.form.option_type || (l.type || "").split(" ")[0] || "CALL").toUpperCase(),
    }))
    .filter((l) => l.token && l.expiry && l.strike > 0), [legs]);

  // The coin behind the hedge. In a ref so changing it does not restart the
  // polling effect -- the token is already part of liveLegsKey, which does.
  const futTokenRef = useRef(null);
  futTokenRef.current = legs[0]?.form?.token || null;

  const canPoll = isEditMode && isOpen && !!selectedAcct && liveLegs.length >= 2;
  // Serialised so the effect restarts only when the contracts themselves
  // change, not on every keystroke that leaves them alone.
  const liveLegsKey = JSON.stringify(liveLegs);

  useEffect(() => {
    if (!canPoll) { setLiveMids(null); setLiveErr(null); return undefined; }
    let stopped = false;

    const poll = async () => {
      // Nothing to look at, nothing to ask for. A background tab polling a
      // venue every two seconds is load nobody is reading.
      if (typeof document !== "undefined" && document.hidden) return;
      try {
        const res = await fetch("/api/options/live-legs", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            account_id: selectedAcct,
            legs: JSON.parse(liveLegsKey),
            // The underlying the hedge is against, priced in the same call.
            fut_token: futTokenRef.current,
          }),
          cache: "no-store",
        });
        const j = await res.json();
        if (stopped) return;
        if (j.error) { setLiveErr(j.error); return; }
        setLiveMids(j.mids || {});
        setLiveFut(j.fut?.price ?? null);
        setLiveAt(new Date());
        setLiveErr(j.legError || j.futError || null);
      } catch (e) {
        if (!stopped) setLiveErr(e.message);
      }
    };

    poll();
    const t = setInterval(poll, 2000);
    return () => { stopped = true; clearInterval(t); };
  }, [canPoll, selectedAcct, liveLegsKey]);

  // The figures the cards show: (live spread - entry spread) x quantity, per
  // side, and the two added.
  const live = useMemo(() => {
    if (!liveMids) return null;
    const midOf = (leg) => {
      if (!leg) return null;
      const k = legKey({
        token: leg.form.token,
        expiry: leg.form.expiry,
        strike: strikeNumber(leg.form.options_strike),
        optType: (leg.form.option_type || (leg.type || "").split(" ")[0] || "CALL").toUpperCase(),
      });
      return liveMids[k]?.mid ?? null;
    };
    const opt = livePnl(legs, midOf);
    const fut = futuresPnl(legs, liveFut);
    return {
      ...opt,
      fut,
      // The strategy as a whole: both halves, and only when at least one of
      // them has something to say.
      total: opt.net !== null || fut ? exactMoney((opt.net || 0) + (fut?.pnl || 0)) : null,
    };
  }, [legs, liveMids, liveFut]);

  // Re-link a leg to the first card's value after it was overridden.
  function relinkLegField(idx, key) {
    setLegs((prev) => {
      const masterValue = prev[masterLegIdx]?.form?.[key] ?? "";
      return prev.map((l, i) => {
        if (i !== idx) return l;
        const overrides = { ...(l.overrides || {}) };
        delete overrides[key];
        return { ...l, overrides, form: { ...l.form, [key]: syncedValueFor(key, masterValue, l.type) } };
      });
    });
  }

  function setLegBulk(idx, updates) {
    setLegs((prev) => prev.map((l, i) =>
      i === idx ? { ...l, form: { ...l.form, ...updates } } : l
    ));
  }

  /* ── Combined figures ───────────────────────────────── */
  const totalInvestment      = legs.reduce((s, l) => s + n(l.form.investment), 0);
  const bookedPnl            = legs.reduce((s, l) => s + n(l.form.net_booked_pnl), 0);
  const combinedApy          = totalInvestment ? (bookedPnl / totalInvestment) * 365 * 100 : null;
  const combinedTotalTheta   = deriveds.reduce((s, d) => s + (d.total_theta_gain_loss  ?? 0), 0);
  const combinedPerDayTheta  = deriveds.reduce((s, d) => s + (d.per_day_theta_gain_loss ?? 0), 0);

  const upside = {
    byLeg: deriveds.map((d) => ({ opt: n(d.upside_opt_pnl), fut: n(d.upside_fut_pnl), mm: n(d.total_mm_loss), net: n(d.estimated_upside_net_pnl) })),
    opt: deriveds.reduce((s, d) => s + n(d.upside_opt_pnl), 0),
    fut: deriveds.reduce((s, d) => s + n(d.upside_fut_pnl), 0),
    mm:  deriveds.reduce((s, d) => s + n(d.total_mm_loss),  0),
    net: deriveds.reduce((s, d) => s + n(d.estimated_upside_net_pnl), 0),
  };
  const downside = {
    byLeg: deriveds.map((d) => ({ opt: n(d.down_opt_pnl), fut: n(d.downside_fut_pnl), mm: n(d.total_mm_loss), net: n(d.estimated_downside_net_pnl) })),
    opt: deriveds.reduce((s, d) => s + n(d.down_opt_pnl),     0),
    fut: deriveds.reduce((s, d) => s + n(d.downside_fut_pnl), 0),
    mm:  deriveds.reduce((s, d) => s + n(d.total_mm_loss),    0),
    net: deriveds.reduce((s, d) => s + n(d.estimated_downside_net_pnl), 0),
  };

  // A YYYY-MM-DD read as local midnight. new Date("2026-09-30") is UTC
  // midnight, which west of Greenwich is the evening before -- and a date a
  // day out moves every scenario figure with it.
  function parseLocalDate(str) {
    const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(str || ""));
    return m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : null;
  }

  // The day a leg is valued from.
  //
  // A live strategy is valued from today: time really has passed and the
  // decay is real. A closed one is not. Valuing it from today means its
  // expiry is behind us, no time value is left, and every "today" figure
  // collapses onto the expiry payoff -- so a closed structure read the same
  // up and down as it did at expiry, which says nothing about how it looked
  // when it was put on. It is valued from its entry date instead: the day it
  // was simulated.
  function valuationDate(form) {
    const today = new Date(); today.setHours(0, 0, 0, 0);
    if (String(form.status || "open").toLowerCase() !== "closed") return today;
    return parseLocalDate(form.entry_date) || today;
  }

  // Days remaining for a leg, optionally rolled forward. Every scenario reads
  // its horizon from here so one leg cannot be priced on a different date
  // from another.
  function legDte(form, daysFwd = 0) {
    const from = valuationDate(form);
    const expD = parseLocalDate(form.expiry);
    const dte  = expD ? Math.max(0, Math.round((expD - from) / 86400000)) : 0;
    return Math.max(0, dte - (daysFwd || 0));
  }

  // True while any leg is being valued from its entry date rather than today,
  // so the page can say so instead of labelling it Today.
  const valuedAtEntry = legs.some((l) => String(l.form.status || "open").toLowerCase() === "closed");
  const valuationLabel = valuedAtEntry
    ? (legs.find((l) => String(l.form.status || "open").toLowerCase() === "closed")?.form.entry_date || "")
    : "";

  // PnL for a leg at a target underlying, `daysFwd` days from now.
  //
  // Rolling the clock forward is just shrinking T: the same Black-Scholes
  // call with less time left, which is what makes theta visible in the
  // scenario. Once a leg reaches expiry there is no time value to model, so
  // it switches to the actual payoff — the two must not be mixed, since
  // pricing an expired option with T=0 is undefined.
  function legBsTodayPnl(form, optType, S_target, daysFwd = 0) {
    const K    = strikeNumber(form.options_strike);
    const ep   = parseFloat(form.opt_entry_price) || 0;
    const qty  = parseFloat(form.opt_entry_qty)   || 0;
    if (!K || !qty) return 0;
    const sigma = Math.max(0.01, (parseFloat(form.iv) || 30) / 100);
    const T     = legDte(form, daysFwd) / 365;
    return T > 0
      ? currentPnl(S_target, K, T, RISK_FREE, sigma, optType, ep, qty)
      : expiryPnl(S_target, K, optType, ep, qty);
  }

  // Furthest expiry in the structure — the slider's ceiling, so "expiry day"
  // means every leg has expired rather than just the nearest one.
  const maxDte = legs.reduce((m, l) => Math.max(m, legDte(l.form, 0)), 0);
  // Row labels say which day is being priced, so a projected figure is never
  // mistaken for today's.
  const bsLabel = bsDaysFwd <= 0 ? "Today BS"
    : bsDaysFwd >= maxDte ? "Expiry BS"
    : `Day ${bsDaysFwd + 1} BS`;

  const bsUpsideCombined = legs.reduce((s, l) => {
    const S   = parseFloat(l.form.fut_entry_price) || 0;
    const opt = (l.form.option_type || "PUT").toUpperCase();
    return s + legBsTodayPnl(l.form, opt, S + (parseFloat(l.form.upside_distance) || 0), bsDaysFwd);
  }, 0);

  const bsDownsideCombined = legs.reduce((s, l) => {
    const S   = parseFloat(l.form.fut_entry_price) || 0;
    const opt = (l.form.option_type || "PUT").toUpperCase();
    return s + legBsTodayPnl(l.form, opt, S - (parseFloat(l.form.down_distance) || 0), bsDaysFwd);
  }, 0);

  /* ── Smart per-leg entry engine ───────────────────────
     Option: maker limit at mid, chases the mid every 5s until filled —
     never falls back to market. Futures: market, right after the option
     fills. Same policy as the single-strategy page, applied per leg,
     sequentially (leg 2 doesn't start until leg 1 is fully done). */
  const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

  function addComboLog(msg) {
    const ts = new Date().toLocaleTimeString("en-IN", { hour12: false });
    setComboEntryLogs(prev => [`[${ts}] ${msg}`, ...prev].slice(0, 100));
  }

  // `h` is this leg's hedge state (see syncLegHedge). It is mutated in place
  // so the caller still holds the true filled/hedged totals even when this
  // throws — a stop mid-fill must not lose track of what already executed,
  // or the filled portion would be left unhedged.
  async function runLegOptionEntry({ accountId, currency, optInst, optQty, h, legLabel, progress, progressIdx, spreadCtx = null, spreadRole = null }) {
    const optDir = optQty > 0 ? "buy" : "sell";
    const totalQty = Math.abs(optQty);
    // Cumulative fill across all re-quotes for this leg — a re-quote after
    // a partial fill must place only the REMAINING unfilled qty, not the
    // full original size again. Confirmed incident: a 3-lot order
    // partially filled 2 lots, got cancelled to re-quote, and the
    // replacement was placed for the full 3 lots again instead of the 1
    // lot still outstanding.
    let filledSoFar = 0;
    // Weighted-average entry price across every order this leg takes to
    // fill — a re-quote after a partial fill means the leg can fill across
    // several orders at different prices, and using only the last order's
    // price (or a post-fill ticker snapshot) doesn't reflect what was
    // actually paid/received.
    let fillWeightedSum = 0;

    async function place(mid) {
      // Re-checked right before every order placement, not just once at the
      // top of a loop iteration — the user can click Cancel at any point,
      // including while an iteration is already mid-flight past its own
      // earlier checks. This is the guard that actually stops a runaway
      // loop; setting the ref alone doesn't abort work already in progress.
      if (comboCancelRef.current) throw new Error("Cancelled by user");
      const remainingQty = Math.max(0, totalQty - filledSoFar);
      // Bounded by the partner leg so the PAIR stays inside the net rule. The
      // clamp is what stops the chase: once the partner's price means paying
      // more than the cap (or receiving less than the floor), this leg simply
      // stops improving instead of following the market indefinitely.
      const wanted = mid;
      mid = spreadBoundedPrice(spreadCtx, spreadRole, mid);
      if (spreadCtx && Math.abs(mid - wanted) > 1e-9) {
        addComboLog(`${legLabel} capped by spread rule: ${wanted.toFixed(5)} → ${mid.toFixed(5)} (net kept within ${spreadCtx.isDebit ? "cap" : "floor"})`);
      }
      if (spreadCtx && spreadRole) spreadCtx.quote[spreadRole === "expensive" ? "exp" : "cheap"] = mid;
      addComboLog(`Placing ${optDir} ${remainingQty}x ${optInst} @ mid ${mid.toFixed(5)}`);
      const res = await fetch("/api/deribit-order", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ account_id: accountId, instrument: optInst, qty: remainingQty, direction: optDir, price: mid, is_market: false, post_only: false }),
      });
      const data = await res.json();
      if (!res.ok || !data.order_id) throw new Error(`Option order failed: ${data.error}`);
      addComboLog(`Order #${data.order_id.slice(-8)} — ${data.order_state}`);
      if (data.order_state === "filled") {
        const px = parseFloat(data.price) || mid;
        fillWeightedSum += remainingQty * px;
        filledSoFar = totalQty;
        if (h) h.filledOpt = totalQty;
        if (progress && progressIdx != null) progress[progressIdx].filled = totalQty;
        // Once a leg is done its ACTUAL fill fixes the net, so the partner is
        // bounded by what was really paid rather than by a quote that is no
        // longer live.
        if (spreadCtx && spreadRole) spreadCtx.fill[spreadRole === "expensive" ? "exp" : "cheap"] = px;
      }
      return { orderId: data.order_id, mid, filled: data.order_state === "filled" };
    }

    const tickRes  = await fetch(`/api/market?account_id=${accountId}&token=${currency}&action=ticker&instrument=${encodeURIComponent(optInst)}`);
    const tickData = await tickRes.json();
    const initialMid = tickData.mid_price_raw ?? 0;
    if (!initialMid) throw new Error(`Could not get option mid price for ${optInst}`);

    let { orderId, mid, filled } = await place(initialMid);
    if (filled) addComboLog("Option filled immediately!");

    // A leg with partners queued behind it stalls the whole spread when it
    // won't fill, and by design nothing overrides that — so say so, loudly and
    // once, rather than letting it sit silently.
    let waitTicks = 0, stallWarned = false;
    while (!filled) {
      if (comboCancelRef.current) {
        await fetch(`/api/deribit-order?account_id=${accountId}&order_id=${orderId}`, { method: "DELETE" }).catch(() => {});
        throw new Error("Cancelled by user");
      }
      // A spread leg that won't fill is the legging case: its partner may
      // already be on, leaving half a spread. The rule deliberately refuses to
      // pay past the band to complete it, so the only remaining lever is the
      // user's — say so once rather than sitting silent.
      if (spreadCtx && !stallWarned && ++waitTicks >= 30) {  // ~60s at 2s/tick
        stallWarned = true;
        const partnerFilled = spreadCtx.fill[spreadRole === "expensive" ? "cheap" : "exp"] != null;
        addComboLog(
          `⚠ ${legLabel} has not filled after ~60s` +
          (partnerFilled
            ? " — its spread partner HAS filled, so you are currently holding half the spread."
            : " — its spread partner is still working too.") +
          ` Price is capped by the ${spreadCtx.isDebit ? `${SPREAD_BUY_CAP_PCT * 100}% debit cap` : `${SPREAD_SELL_FLOOR_PCT * 100}% credit floor`}` +
          `, so it will not chase further. STOP and adjust if you want out.`
        );
      }
      await sleep(2000);
      if (comboCancelRef.current) {
        await fetch(`/api/deribit-order?account_id=${accountId}&order_id=${orderId}`, { method: "DELETE" }).catch(() => {});
        throw new Error("Cancelled by user");
      }
      const stRes  = await fetch(`/api/deribit-order?account_id=${accountId}&order_id=${orderId}`);
      const stData = await stRes.json();
      const filledOnThisOrder = parseFloat(stData.filled_amount ?? 0);
      const cumFilled = filledSoFar + filledOnThisOrder;
      // Publish the live fill so the hedge tracks it continuously — and so a
      // stop at this instant still knows exactly how much needs hedging.
      if (progress && progressIdx != null) progress[progressIdx].filled = cumFilled;
      if (h) {
        h.filledOpt = cumFilled;
        try {
          await syncLegHedge({ accountId, currency, h, progress, settled: false, legLabel });
        } catch (e) { addComboLog(`${legLabel} hedge error: ${e.message}`); }
      }
      if (stData.order_state === "filled" || cumFilled >= totalQty - 1e-9) {
        addComboLog("Option filled!");
        fillWeightedSum += filledOnThisOrder * (parseFloat(stData.price) || mid);
        filledSoFar = totalQty;
        if (h) h.filledOpt = totalQty;
        if (progress && progressIdx != null) progress[progressIdx].filled = totalQty;
        filled = true;
        break;
      }

      const tRes  = await fetch(`/api/market?account_id=${accountId}&token=${currency}&action=ticker&instrument=${encodeURIComponent(optInst)}`);
      const tData = await tRes.json();
      const rawMid = tData.mid_price_raw ?? 0;
      // Compare what would ACTUALLY be quoted, not the raw mid — otherwise a
      // leg already sitting at its bound re-quotes every tick to the same
      // clamped price, surrendering queue position for nothing.
      const newMid = spreadBoundedPrice(spreadCtx, spreadRole, rawMid);
      if (rawMid > 0 && Math.abs(newMid - mid) > 0.00002) {
        addComboLog(`Mid ${mid.toFixed(5)} → ${newMid.toFixed(5)}, re-placing for remaining ${(totalQty - cumFilled).toFixed(4)}`);
        // Confirm the cancel actually went through before placing a
        // replacement — otherwise a failed/late cancel (e.g. the order
        // just filled) leaves the old order live and a new one gets placed
        // on top of it. Confirmed incident: two full-size orders open
        // simultaneously, 5 seconds apart. The cancel response also carries
        // the most accurate filled_amount at the moment of cancellation.
        const cancelRes  = await fetch(`/api/deribit-order?account_id=${accountId}&order_id=${orderId}`, { method: "DELETE" });
        const cancelData = await cancelRes.json().catch(() => ({}));
        if (!cancelRes.ok) {
          addComboLog(`Cancel failed (${cancelData.error || cancelRes.status}) — re-checking next tick instead of placing a duplicate order.`);
          continue;
        }
        const filledByThisOrder = parseFloat(cancelData.filled_amount ?? filledOnThisOrder);
        fillWeightedSum += filledByThisOrder * (parseFloat(cancelData.price) || mid);
        filledSoFar = filledSoFar + filledByThisOrder;
        if (h) h.filledOpt = filledSoFar;
        if (progress && progressIdx != null) progress[progressIdx].filled = filledSoFar;
        if (filledSoFar >= totalQty - 1e-9) {
          addComboLog("Option filled during cancel!");
          filledSoFar = totalQty;
          filled = true;
          break;
        }
        ({ orderId, mid, filled } = await place(newMid));
      } else if (filledOnThisOrder > 0) {
        addComboLog(`Partially filled ${filledOnThisOrder} on this order — waiting @ ${mid.toFixed(5)}`);
      } else {
        addComboLog(`Waiting — order open @ ${mid.toFixed(5)}`);
      }
    }

    // fillWeightedSum/totalQty is the TRUE average fill price across every
    // order this leg took to fill, in Deribit's raw coin-denominated terms
    // (e.g. 0.0195 ETH) — options are quoted that way, not in USD. Convert
    // using a fresh underlying price fetch (the option's own raw price can
    // legitimately move a lot between re-quotes; the underlying moving
    // slightly in the few seconds since the last tick is a much smaller
    // residual error than using the wrong price entirely, which is what a
    // post-fill ticker snapshot did before this fix).
    const avgPriceRaw = totalQty > 0 ? fillWeightedSum / totalQty : null;
    // Linear (USDC/USDT-settled) tokens like SOL_USDC/XRP_USDC quote the
    // option premium directly in USD already — multiplying by underlying_price
    // (~$74 for SOL) would inflate a ~$1 premium to ~$74. Mirrors the isLinear
    // check in /api/market's ticker route.
    if (/_USDC$|_USDT$/i.test(currency)) return avgPriceRaw;
    try {
      const tRes  = await fetch(`/api/market?account_id=${accountId}&token=${currency}&action=ticker&instrument=${encodeURIComponent(optInst)}`);
      const tData = await tRes.json();
      if (avgPriceRaw != null) {
        const toUsd = tData.underlying_price || (tData.mark_price_raw ? tData.mark_price_usd / tData.mark_price_raw : 1);
        return avgPriceRaw * toUsd;
      }
      return tData.mark_price_usd ?? null;
    } catch { return null; }
  }

  // Brings ONE leg's futures hedge up to the fraction of that leg's option
  // which has actually filled. Same two changes as the single-leg page:
  //
  //  1. PROPORTIONAL, not all-or-nothing. Previously a leg whose option was
  //     stopped or errored mid-fill was marked "rejected" and its futures step
  //     skipped entirely — leaving the filled portion of a short option naked,
  //     which on a short call is unbounded risk.
  //  2. MAKER, not market. Posted at the near touch with post_only: Deribit
  //     charges 0% maker vs 0.05% taker on BTC-PERPETUAL, and post_only makes
  //     Deribit reprice rather than let the order cross, so it can never
  //     silently pay taker.
  //
  // Progress is tracked as a FRACTION of each order (filled_amount ÷ amount),
  // which is unit-free — "amount" is USD notional for inverse futures but coin
  // qty for linear ones, and the client never has to replicate that mapping.
  // `h` is the leg's mutable hedge state; returns true once caught up.
  // `progress` is the shared per-leg fill tally for the whole structure:
  // [{ filled, total }, ...]. The hedge tracks the STRUCTURE's fill, not the
  // fill of whichever leg happens to carry fut_qty — measuring per-leg made
  // the hedge timeline depend on an entry-form detail. With fut_qty on the
  // expensive leg the hedge went on early; parked on the cheap leg (placed
  // last under premium priority) the entire spread filled with NO hedge and
  // all of it arrived in one lump at the end. Same structure, same size,
  // completely different exposure. Each leg still contributes its own fut_qty,
  // just scaled by the shared ratio, so the totals come out identical either way.
  async function syncLegHedge({ accountId, currency, h, progress, settled, legLabel }) {
    if (!h.futInst || !h.futQty) return true;
    const totalFut = Math.abs(h.futQty);

    const credit = (coin, price) => {
      if (!(coin > 0)) return;
      h.hedged   = (h.hedged || 0) + coin;
      h.weighted = (h.weighted || 0) + coin * (parseFloat(price) || 0);
    };

    if (h.orderId) {
      const d = await fetch(`/api/deribit-order?account_id=${accountId}&order_id=${h.orderId}`)
        .then(r => r.json()).catch(() => ({}));
      const placed = h.orderCoin || 0;
      const frac = parseFloat(d.amount) > 0 ? (parseFloat(d.filled_amount) || 0) / parseFloat(d.amount) : 0;

      if (d.order_state === "filled") {
        credit(placed, d.price);
        addComboLog(`${legLabel} hedge filled ${placed} @ ${d.price} (maker)`);
        h.orderId = null; h.orderCoin = 0;
      } else if (d.order_state === "cancelled" || d.order_state === "rejected") {
        credit(placed * frac, d.price);
        h.orderId = null; h.orderCoin = 0;
      } else {
        const fD = await fetch(`/api/market?account_id=${accountId}&token=${currency}&action=futures&instrument=${encodeURIComponent(h.futInst)}`)
          .then(r => r.json()).catch(() => ({}));
        const touch = h.futDir === "buy" ? fD.best_bid : fD.best_ask;
        if (touch > 0 && h.orderPrice > 0 && Math.abs(touch - h.orderPrice) > 1e-9) {
          const cRes = await fetch(`/api/deribit-order?account_id=${accountId}&order_id=${h.orderId}`, { method: "DELETE" });
          const cD   = await cRes.json().catch(() => ({}));
          if (!cRes.ok) return false; // cancel failed — retry rather than risk a duplicate
          const cFrac = parseFloat(cD.amount) > 0 ? (parseFloat(cD.filled_amount) || 0) / parseFloat(cD.amount) : frac;
          credit(placed * cFrac, cD.price);
          h.orderId = null; h.orderCoin = 0;
        } else {
          return false; // resting at the right price
        }
      }
    }

    const startAll  = (progress || []).reduce((sum, x) => sum + (x?.total  || 0), 0);
    const filledAll = (progress || []).reduce((sum, x) => sum + (x?.filled || 0), 0);
    const ratio  = startAll > 0 ? Math.min(1, filledAll / startAll) : 1;
    const need   = totalFut * ratio - (h.hedged || 0);
    if (need <= 1e-9) return settled || (ratio >= 1 && (h.hedged || 0) >= totalFut - 1e-9);
    if (settled && need < totalFut * 0.01) {
      addComboLog(`${legLabel} remaining hedge ${need.toFixed(6)} is negligible — finishing.`);
      return true;
    }

    const fD = await fetch(`/api/market?account_id=${accountId}&token=${currency}&action=futures&instrument=${encodeURIComponent(h.futInst)}`)
      .then(r => r.json()).catch(() => ({}));
    const touch = h.futDir === "buy" ? fD.best_bid : fD.best_ask;
    if (!(touch > 0)) return false;

    const data = await fetch("/api/deribit-order", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        account_id: accountId, instrument: h.futInst, qty: need,
        direction: h.futDir, price: touch, is_market: false, post_only: true,
      }),
    }).then(r => r.json()).catch(() => ({}));
    if (!data.order_id) {
      addComboLog(`${legLabel} hedge order failed: ${data.error || "unknown"} — will retry.`);
      return false;
    }
    addComboLog(`${legLabel} hedging ${need.toFixed(6)} (structure ${(ratio * 100).toFixed(0)}% filled) — maker ${h.futDir} @ ${touch}`);
    h.orderId = data.order_id; h.orderPrice = touch; h.orderCoin = need;
    return false;
  }

  // Works a leg's hedge to completion once its option side has settled —
  // whether it filled fully or was stopped part-way.
  async function settleLegHedge({ accountId, currency, h, progress, legLabel }) {
    if (!h.futInst || !h.futQty) return null;
    for (let i = 0; i < 150; i++) { // ~5 min ceiling, then hand back what's done
      const done = await syncLegHedge({ accountId, currency, h, progress, settled: true, legLabel });
      if (done) break;
      await sleep(2000);
    }
    return h.hedged > 0 && h.weighted > 0 ? h.weighted / h.hedged : null;
  }

  // Open the structure on Alpaca.
  //
  // Deliberately NOT the Deribit path below. That one works a spread's two legs
  // together against a net price, re-prices as the book moves and hedges on
  // Deribit futures -- none of which maps onto a venue that fills each leg on
  // its own and hedges with the stock. Sharing the code would mean teaching
  // every step which venue it is on; this way the venue that is already
  // trading cannot be broken by this one.
  //
  // The server does the work: it validates every leg before placing any, goes
  // longs-then-shorts-then-hedge, and reports what reached the account. All
  // this does is hand it the structure and show what came back.
  async function handleExecuteAlpaca() {
    setExecuteError(null); setExecuteResult(null); setAlpacaRun(null); setComboEntryLogs([]);
    const token = (legs[0]?.form.token || "").toUpperCase();
    if (!token) { setExecuteError("Select a coin first."); return; }

    // Only legs with an option quantity. A futures-only leg carries no option
    // order; its fut_qty still counts towards the hedge below.
    const payloadLegs = legs
      .filter(l => parseFloat(l.form.opt_entry_qty))
      .map(l => ({
        token: (l.form.token || token).toUpperCase(),
        expiry: l.form.expiry,
        options_strike: l.form.options_strike,
        option_type: l.form.option_type,
        opt_entry_qty: parseFloat(l.form.opt_entry_qty),
        // The price the spread is worked at. Each side's two legs are sent as
        // ONE net-priced order, and this is what that net is built from --
        // without it there is no spread to work, only two loose legs.
        opt_entry_price: l.form.opt_entry_price,
      }));
    if (!payloadLegs.length) { setExecuteError("No legs with a quantity to place."); return; }

    // One stock order for the whole structure, not one per leg. The legs each
    // record the hedge the structure needs, so they are summed -- placing a
    // leg's figure per leg would hedge the same exposure several times over.
    const futQty = legs.reduce((t, l) => t + (parseFloat(l.form.fut_qty) || 0), 0);

    setExecuting(true);
    setComboEntryPhase("running");
    try {
      const res = await fetch("/api/execute-alpaca", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          account_id: selectedAcct, legs: payloadLegs,
          fut_token: token, fut_qty: futQty,
        }),
      });
      const data = await res.json();
      setAlpacaRun(data);
      // The log is shown whether it worked or not: a run that stopped
      // part-way is exactly when you need to see how far it got.
      setComboEntryLogs((data.log || []).map(l => {
        if (l.step === "venue") return `venue: ${l.paper ? "PAPER" : "LIVE"} ${l.endpoint}`;
        if (l.step === "hedge-quote") {
          return `hedge-quote: ${l.label} bid ${l.bid} / ask ${l.ask} (${l.feed})`
            + ` → limit ${l.limit}, crossing by ${l.crossedBy}`;
        }
        const parts = [`${l.step}:`, l.label, l.symbol];
        if (l.net != null) parts.push(`x${l.qty} at net ${l.net} (${l.net < 0 ? "credit" : "debit"})`);
        else if (l.side) parts.push(`${l.side} ${l.qty ?? ""} @ ${l.limit ?? "?"}`);
        if (l.step === "plan" && l.steps) parts.push(l.steps.join(" · "));
        if (l.avg != null) parts.push(`filled @ ${l.avg}`);
        if (l.status) parts.push(`status ${l.status}`);
        if (l.note) parts.push(`(${l.note})`);
        return parts.filter(Boolean).join(" ");
      }));
      if (!data.ok) setExecuteError(data.error || "The run did not complete.");
      setComboEntryPhase("done");
    } catch (e) {
      setExecuteError(`Could not reach the server: ${e.message}. Check Alpaca for open orders before trying again.`);
      setComboEntryPhase("done");
    } finally {
      setExecuting(false);
    }
  }

  async function handleExecute() {
    setExecuteError(null); setExecuteResult(null); setComboEntryLogs([]);
    if (!selectedAcct) { setExecuteError("Select an account first."); return; }
    if (alpacaAcct) return handleExecuteAlpaca();
    // Lock in the group_id now, before anything else — the auto-close job
    // (created right after execution completes) and any later "Save
    // Strategy" must share the exact same value, or the Monitor page can
    // never find the job for a saved leg. Without this, a brand-new (not
    // edit-mode) strategy would get one group_id for the job (generated
    // here at execute time) and a completely different one for the saved
    // trades (generated independently, later, by saveStrategies) — leaving
    // a live, unmonitored position with an orphaned job nobody can find.
    if (!comboGroupIdRef.current) comboGroupIdRef.current = editGroup || `combined_${Date.now()}`;
    comboCancelRef.current = false;
    setComboEntryPhase("running");
    setExecuting(true);
    const filledLegs = [];
    try {
      // Freeze account balance into each leg's Investment field before placing orders
      const tokenSet = new Set(legs.map(l => (l.form.token || "ETH").toUpperCase()).filter(Boolean));
      const balances = {};
      await Promise.all([...tokenSet].map(async (currency) => {
        try {
          const r = await fetch(`/api/balance?account_id=${selectedAcct}&currency=${currency}`);
          const d = await r.json();
          if (r.ok && d.equity != null) balances[currency] = d.equity;
        } catch { /* non-fatal */ }
      }));
      legs.forEach((leg, i) => {
        const currency = (leg.form.token || "ETH").toUpperCase();
        if (balances[currency] != null) setLegBulk(i, { investment: String(balances[currency]) });
      });

      // Build + validate every leg's plan up front — fail fast before
      // placing anything, and so both phases below can address legs by a
      // stable index.
      const plans = [];
      legs.forEach((leg, i) => {
        const optQty = parseFloat(leg.form.opt_entry_qty) || 0;
        const futQty = parseFloat(leg.form.fut_qty) || 0;
        if (optQty === 0 && futQty === 0) return;
        const optInst = buildDeribitInst(leg.form.token, leg.form.expiry, leg.form.options_strike, leg.form.option_type);
        const futInst = buildFuturesInst(leg.form.token, leg.form.fut_instrument_type);
        if (optQty !== 0 && !optInst) throw new Error(`Leg ${i + 1}: Select expiry and strike to determine the option instrument.`);
        plans.push({ i, leg, optQty, futQty, currency: (leg.form.token || "ETH").toUpperCase(), optInst, futInst });
      });

      // One hedge state per leg, created BEFORE phase 1 and mutated in place
      // as the option fills. Holding it out here is what lets phase 2 still
      // see how much a leg filled even when that leg threw (stopped, errored)
      // — the case that previously left a filled option with no hedge at all.
      const hedges = plans.map(p => ({
        futInst: p.futInst, futQty: p.futQty,
        futDir: p.futQty > 0 ? "buy" : "sell",
        hedged: 0, weighted: 0, orderId: null, orderPrice: 0, orderCoin: 0, filledOpt: 0,
      }));

      // Shared fill tally for the whole structure — every option leg reports
      // into it, and the hedge ratio is read from it. A futures-only leg
      // (optQty 0) contributes nothing, so it can't dilute the ratio.
      const progress = plans.map(p => ({ filled: 0, total: Math.abs(p.optQty) }));

      // Phase 1 — a spread's two legs go in TOGETHER, governed by the net
      // price of the pair rather than by each leg's own premium.
      //
      // Deribit fills legs independently and its native CS/PS combo
      // instruments are empty (zero bid, zero ask, zero volume on every
      // SOL_USDC spread checked), so "together" here means both legs working
      // at once with their prices bounded so the PAIR stays inside the rule —
      // a synthetic spread, not an atomic one.
      //
      // Legs with no partner (a naked short, a futures-only leg) have no net
      // to satisfy and simply go in on their own.
      const premiumOf   = (p) => Math.abs(parseFloat(p.leg.form.opt_entry_price) || 0);
      const strikeOf    = (p) => Math.abs(parseFloat(p.leg.form.options_strike) || 0);
      const isBuyLeg    = (p) => p.optQty > 0;
      const spreadKeyOf = (p) => (p.leg.form.option_type
        || (String(p.leg.type).startsWith("CALL") ? "CALL" : "PUT"));

      const byType = {};
      plans.forEach((p, idx) => {
        if (p.optQty === 0) return;                 // futures-only leg
        const k = spreadKeyOf(p);
        (byType[k] = byType[k] || []).push({ p, idx });
      });

      // Pre-seeded so skipped legs still line up with plans by index in phase 2.
      const optOutcomes = plans.map(() => ({ status: "fulfilled", value: null }));

      // A pair only counts as a spread when it is genuinely one: same type,
      // two legs, opposite directions, different strikes. Anything else is
      // treated as independent legs rather than forced into a net rule that
      // would not mean anything.
      const units = [];
      Object.entries(byType).forEach(([k, list]) => {
        if (list.length === 2
            && isBuyLeg(list[0].p) !== isBuyLeg(list[1].p)
            && strikeOf(list[0].p) !== strikeOf(list[1].p)) {
          const sorted = [...list].sort((a, b) => premiumOf(b.p) - premiumOf(a.p));
          units.push({ kind: "spread", label: k, expensive: sorted[0], cheap: sorted[1] });
        } else {
          if (list.length > 2) {
            addComboLog(`${k}: ${list.length} legs — not a single spread, placing each independently (no net rule applied).`);
          }
          list.forEach(one => units.push({ kind: "single", label: k, one }));
        }
      });

      await Promise.all(units.map(async (unit) => {
        if (unit.kind === "single") {
          const { p, idx } = unit.one;
          addComboLog(`Leg ${p.i + 1} (${p.leg.type}): no spread partner — placing on its own.`);
          try {
            optOutcomes[idx] = { status: "fulfilled", value: await runLegOptionEntry({
              accountId: selectedAcct, currency: p.currency, optInst: p.optInst, optQty: p.optQty,
              h: hedges[idx], legLabel: `Leg ${p.i + 1}`, progress, progressIdx: idx,
            }) };
          } catch (e) {
            optOutcomes[idx] = { status: "rejected", reason: e };
          }
          return;
        }

        const { expensive, cheap, label } = unit;
        const width = Math.abs(strikeOf(expensive.p) - strikeOf(cheap.p));
        // Buying the expensive strike means paying the net (a debit); selling
        // it means receiving the net (a credit). That single fact decides
        // which side of the band the pair has to stay on.
        const isDebit = isBuyLeg(expensive.p);

        // Shared price view for the pair. A filled leg's actual fill price
        // pins the net from then on; until then the live quote stands in.
        const ctx = {
          width, isDebit,
          quote: {}, fill: {},
          priceOf(role) {
            const key = role === "expensive" ? "exp" : "cheap";
            return this.fill[key] != null ? this.fill[key] : this.quote[key];
          },
        };

        const entryNet = premiumOf(expensive.p) - premiumOf(cheap.p);
        const entryPct = width > 0 ? entryNet / width : 0;
        const okAtEntry = isDebit ? entryPct <= SPREAD_BUY_CAP_PCT : entryPct >= SPREAD_SELL_FLOOR_PCT;
        addComboLog(
          `${label} spread ${strikeOf(cheap.p)}/${strikeOf(expensive.p)} width ${width}: ` +
          `net ${entryNet.toFixed(4)} = ${(entryPct * 100).toFixed(1)}% ` +
          `(${isDebit ? "debit" : "credit"}, target ${SPREAD_TARGET_PCT * 100}%, ` +
          `${isDebit ? `cap ${SPREAD_BUY_CAP_PCT * 100}%` : `floor ${SPREAD_SELL_FLOOR_PCT * 100}%`})`
        );

        if (!okAtEntry) {
          // Refusing here is the whole point of the rule — entering outside
          // the band is the trade being wrong, not the execution.
          const msg = isDebit
            ? `${label} spread would cost ${(entryPct * 100).toFixed(1)}% of width, above the ${SPREAD_BUY_CAP_PCT * 100}% cap — not entering.`
            : `${label} spread would only pay ${(entryPct * 100).toFixed(1)}% of width, below the ${SPREAD_SELL_FLOOR_PCT * 100}% floor — not entering.`;
          addComboLog(`⚠ ${msg}`);
          [expensive, cheap].forEach(({ idx }) => {
            optOutcomes[idx] = { status: "rejected", reason: new Error(msg) };
          });
          return;
        }

        addComboLog(`${label} spread: placing both legs together (Leg ${expensive.p.i + 1} + Leg ${cheap.p.i + 1}).`);

        await Promise.all([["expensive", expensive], ["cheap", cheap]].map(async ([role, { p, idx }]) => {
          try {
            optOutcomes[idx] = { status: "fulfilled", value: await runLegOptionEntry({
              accountId: selectedAcct, currency: p.currency, optInst: p.optInst, optQty: p.optQty,
              h: hedges[idx], legLabel: `Leg ${p.i + 1}`, progress, progressIdx: idx,
              spreadCtx: ctx, spreadRole: role,
            }) };
          } catch (e) {
            optOutcomes[idx] = { status: "rejected", reason: e };
            addComboLog(`Leg ${p.i + 1} (${role} leg of the ${label} spread) stopped: ${e.message}`);
          }
        }));
      }));

      // Phase 2 — finish each leg's hedge against what its option ACTUALLY
      // filled. A leg that threw is no longer skipped: if part of it filled,
      // that part still gets hedged, because abandoning it would leave a live
      // short option naked. A leg that filled nothing needs nothing.
      addComboLog(`Completing futures hedges against actual option fills...`);
      const futOutcomes = await Promise.allSettled(plans.map(async (p, idx) => {
        const h = hedges[idx];
        if (!h.futInst || p.futQty === 0) return null;
        // Nothing anywhere in the structure filled — hedging would create
        // naked futures exposure against options that don't exist.
        const anyFilled = progress.some(x => x.filled > 0);
        const hasOptions = progress.some(x => x.total > 0);
        if (hasOptions && !anyFilled) {
          addComboLog(`Leg ${p.i + 1}: no option filled anywhere — no hedge needed.`);
          return null;
        }
        // A futures-only structure (no option legs at all) hedges in full:
        // ratio falls back to 1 when there is nothing to measure against.
        return await settleLegHedge({
          accountId: selectedAcct, currency: p.currency, h,
          progress, legLabel: `Leg ${p.i + 1}`,
        });
      }));

      plans.forEach((p, idx) => {
        const optFillPrice = optOutcomes[idx].status === "fulfilled" ? optOutcomes[idx].value : null;
        const futFillPrice = futOutcomes[idx].status === "fulfilled" ? futOutcomes[idx].value : null;
        filledLegs.push({
          legType: p.leg.type,
          optInst: p.optInst, optQty: p.optQty, optDir: p.optQty > 0 ? "sell" : "buy", optFillPrice,
          futInst: p.futInst, futQty: p.futQty, futDir: p.futQty > 0 ? "sell" : "buy", futFillPrice,
        });
        setLegBulk(p.i, {
          ...(optFillPrice != null ? { opt_entry_price: optFillPrice.toFixed(4) } : {}),
          ...(futFillPrice != null ? { fut_entry_price: String(futFillPrice) } : {}),
        });
      });

      comboFilledLegsRef.current = filledLegs;
      setExecuteResult(filledLegs);

      const failedLegs = plans.filter((p, idx) =>
        (p.optQty !== 0 && optOutcomes[idx].status === "rejected") ||
        (p.futQty !== 0 && optOutcomes[idx].status !== "rejected" && futOutcomes[idx].status === "rejected")
      );
      if (failedLegs.length) {
        failedLegs.forEach((p, idx) => {
          const optErr = optOutcomes[plans.indexOf(p)].status === "rejected" ? optOutcomes[plans.indexOf(p)].reason?.message || optOutcomes[plans.indexOf(p)].reason : null;
          const futErr = futOutcomes[plans.indexOf(p)].status === "rejected" ? futOutcomes[plans.indexOf(p)].reason?.message || futOutcomes[plans.indexOf(p)].reason : null;
          addComboLog(`Leg ${p.i + 1} FAILED — ${optErr || futErr}`);
        });
        setComboEntryPhase("error");
        setExecuteError(
          `Leg${failedLegs.length > 1 ? "s" : ""} ${failedLegs.map(p => p.i + 1).join(", ")} failed. ` +
          `Successfully filled legs were entered and hedged — check the log above and retry the failed leg(s) manually.`
        );
      } else {
        setComboEntryPhase("done");
      }
    } catch (e) {
      setExecuteError(e.message);
      setComboEntryPhase("error");
    } finally {
      setExecuting(false);
    }
  }

  function cancelComboExecute() {
    comboCancelRef.current = true;
    addComboLog("Cancel requested — waiting for current leg to unwind…");
  }

  /* ── Combo auto-close (server-side job spanning all legs) ───────────── */
  async function pollComboAcJob(jobId) {
    try {
      const r = await fetch(`/api/auto-close-combo?id=${jobId}`);
      const d = await r.json();
      if (d.job) {
        setComboAcJob(d);
        if (["completed", "failed", "stopped"].includes(d.job.status)) {
          clearInterval(comboAcTimerRef.current);
        }
      }
    } catch {}
  }

  async function startComboAutoClose(filledLegs) {
    setComboAcError(null);
    const legsToUse = filledLegs && filledLegs.length ? filledLegs : comboFilledLegsRef.current;
    if (!(parseFloat(comboTargetPnl) > 0)) { setComboAcError("Enter a Booking PnL Target first."); return; }
    if (!legsToUse.length) { setComboAcError("No executed legs to monitor — run Execute first."); return; }
    if (!selectedAcct) { setComboAcError("Select an account first."); return; }

    setComboAcStarting(true);
    try {
      const token   = (legs[0]?.form.token || "ETH").toUpperCase();
      const groupId = comboGroupIdRef.current || editGroup || `combined_${Date.now()}`;

      // If this group already has a PRIOR combo job — most commonly a
      // failed one (IP whitelist block, Deribit outage) — reuse ITS
      // initial collateral instead of snapshotting current equity fresh.
      // The position itself never changed; only monitoring stopped and is
      // being restarted, so the PnL baseline must stay "since the position
      // was actually entered", not "since this restart".
      let initialTotalUsd = null;
      let initialUsdcEquityUsd = null;
      let effectiveMonitorMode = comboMonitorMode;
      try {
        const priorData = await fetch(`/api/auto-close-combo?group_id=${groupId}`).then(r => r.json());
        // != null only — initial_total_usd can legitimately be 0 or
        // negative under coin-only tracking (a coin-margined wallet can go
        // negative), so a ">0" filter here would wrongly skip a real,
        // reusable baseline and silently reset it to a fresh snapshot.
        const withInitial = (priorData.jobs || [])
          .filter(j => j.initial_total_usd != null)
          .sort((a, b) => b.id - a.id)[0];
        if (withInitial) {
          initialTotalUsd = parseFloat(withInitial.initial_total_usd);
          initialUsdcEquityUsd = withInitial.initial_usdc_equity_usd != null ? parseFloat(withInitial.initial_usdc_equity_usd) : null;
          // Reuse the ORIGINAL job's mode, not whatever the UI currently
          // shows — the baseline being reused was captured under that mode.
          if (withInitial.monitor_mode) effectiveMonitorMode = withInitial.monitor_mode;
        }
      } catch { /* fall through to a fresh snapshot below */ }
      if (initialTotalUsd == null) {
        const bal = await fetch(`/api/balance?account_id=${selectedAcct}&mode=collateral&token=${token}`).then(r => r.json());
        if (bal.error) throw new Error(bal.error);
        // PnL/target tracking is coin-equity for coin-margined tokens
        // (BTC/ETH) unless the user picked "Combined" — the USDC side
        // (futures hedge collateral) is then excluded from the trigger
        // decision, only kept for reference in the alert.
        const isCoinMargined = bal.coin_symbol !== "USDC";
        const useCoinOnly = isCoinMargined && effectiveMonitorMode !== "combined";
        initialTotalUsd = useCoinOnly ? (bal.coin_equity_usd ?? 0) : (bal.total_usd ?? 0);
        initialUsdcEquityUsd = isCoinMargined ? (bal.usdc_equity ?? 0) : null;
      }

      const legsPayload = legsToUse.map(l => ({
        leg_type: l.legType,
        opt_instrument: l.optInst, opt_qty: Math.abs(l.optQty || 0), opt_dir: l.optDir, opt_entry_price: l.optFillPrice,
        fut_instrument: l.futInst, fut_qty: Math.abs(l.futQty || 0), fut_dir: l.futDir, fut_entry_price: l.futFillPrice,
      }));

      const res = await fetch("/api/auto-close-combo", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          group_id:          groupId,
          account_id:        selectedAcct,
          token,
          initial_total_usd: initialTotalUsd,
          initial_usdc_equity_usd: initialUsdcEquityUsd,
          monitor_mode:      effectiveMonitorMode,
          target_pnl:        parseFloat(comboTargetPnl),
          legs:               legsPayload,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Failed to start combo auto-close job");

      clearInterval(comboAcTimerRef.current);
      pollComboAcJob(data.id);
      comboAcTimerRef.current = setInterval(() => pollComboAcJob(data.id), 5000);
    } catch (e) {
      setComboAcError(e.message);
    } finally {
      setComboAcStarting(false);
    }
  }

  async function stopComboAutoClose() {
    if (!comboAcJob?.job?.id) return;
    try {
      await fetch(`/api/auto-close-combo?id=${comboAcJob.job.id}`, { method: "DELETE" });
      pollComboAcJob(comboAcJob.job.id);
    } catch (e) { setComboAcError(e.message); }
  }

  // For a strategy that's already open on the exchange (saved/executed
  // earlier, no monitor running) — starts the combo job directly off the
  // currently-loaded leg data, WITHOUT placing any new orders. Edit mode
  // only, since it needs entry prices/qty that only exist for a saved leg.
  function startMonitorForExisting() {
    const filled = legs.map((leg) => {
      const optQty = parseFloat(leg.form.opt_entry_qty) || 0;
      const futQty = parseFloat(leg.form.fut_qty) || 0;
      return {
        legType: leg.type,
        optInst: buildDeribitInst(leg.form.token, leg.form.expiry, leg.form.options_strike, leg.form.option_type),
        optQty, optDir: optQty > 0 ? "sell" : "buy", optFillPrice: parseFloat(leg.form.opt_entry_price) || null,
        futInst: buildFuturesInst(leg.form.token, leg.form.fut_instrument_type),
        futQty, futDir: futQty > 0 ? "sell" : "buy", futFillPrice: parseFloat(leg.form.fut_entry_price) || null,
      };
    }).filter(l => l.optQty !== 0 || l.futQty !== 0);
    comboFilledLegsRef.current = filled;
    startComboAutoClose(filled);
  }

  async function handleExecuteAndAutoClose() {
    // The auto-close monitor prices against Deribit futures and reads coin
    // equity from Deribit, so it cannot follow an Alpaca position. Stopping
    // here places nothing -- better than opening the structure and then
    // leaving it under a monitor that will never close it.
    if (alpacaAcct) {
      setComboAcError("Auto-Close works on Deribit only. Use Execute to place the Alpaca legs, then close them from Positions.");
      return;
    }
    if (!(parseFloat(comboTargetPnl) > 0)) { setComboAcError("Enter a Booking PnL Target first."); return; }
    setComboAcError(null);
    setComboAutoCloseAfterEntry(true);
    await handleExecute();
  }

  // Places the legs and stops there — no target required, no monitor started.
  // The flag is cleared explicitly rather than assumed false: it persists on
  // the component, so a previous "Execute + Auto-Close" click that errored out
  // could otherwise leave it set and silently start a monitor off this run.
  async function handleExecuteOnly() {
    setComboAcError(null);
    setComboAutoCloseAfterEntry(false);
    await handleExecute();
  }

  /* ── Save handlers ──────────────────────────────────── */
  async function saveStrategies() {
    setSaving(true); setSaveMsg(null); setSaveErr(null);
    try {
      // Reuse the group_id an already-run Execute locked in, so the saved
      // trades line up with whatever auto-close job was created for them —
      // only generate a fresh one if this strategy was never executed.
      const groupId = comboGroupIdRef.current || `combined_${Date.now()}`;
      comboGroupIdRef.current = groupId;
      // Each leg records the card it was sitting on, so reopening the
      // strategy rebuilds the same layout. Saved one at a time so a failure
      // part-way leaves a readable prefix rather than an arbitrary subset.
      const ids = [];
      for (let i = 0; i < legs.length; i++) {
        const j = await fetch("/api/options/trades", {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ ...legs[i].form, group_id: groupId, leg_index: i, account_id: selectedAcct || undefined }),
        }).then((r) => r.json());
        if (!j.ok && !j.id) throw new Error(j.error || "Save failed");
        ids.push(j.id);
      }
      setSaveMsg(`Saved ${ids.length} legs. Redirecting…`);
      setTimeout(() => router.push("/options"), 1800);
    } catch (err) { setSaveErr(err.message); }
    finally { setSaving(false); }
  }

  async function updateStrategies() {
    setSaving(true); setSaveMsg(null); setSaveErr(null);
    try {
      // Every leg is re-stamped with the card it now sits on, not just the
      // new ones. Removing or adding a leg shifts the cards after it, and
      // writing all of them keeps the stored positions contiguous and in step
      // with what is on screen.
      for (let i = 0; i < legs.length; i++) {
        const leg = legs[i];
        const id = leg.savedId;
        const acctPatch = selectedAcct ? { account_id: selectedAcct } : {};
        const payload = { ...leg.form, group_id: editGroup, leg_index: i, ...acctPatch };
        const j = id
          ? await fetch(`/api/options/trades/${id}`, {
              method: "PUT", headers: { "Content-Type": "application/json" },
              body: JSON.stringify(payload),
            }).then((r) => r.json())
          : await fetch("/api/options/trades", {
              method: "POST", headers: { "Content-Type": "application/json" },
              body: JSON.stringify(payload),
            }).then((r) => r.json());
        if (j.error) throw new Error(j.error);
        if (!id && !j.id) throw new Error("Save failed");
      }
      // Deleted last, and only once every surviving leg has been written: if
      // the update fails part-way the group is still whole, and the removals
      // can be retried by pressing Update again.
      for (const id of removedIds) {
        const res = await fetch(`/api/options/trades/${id}`, { method: "DELETE" });
        // Already gone is the outcome that was wanted, so it is not an error.
        if (!res.ok && res.status !== 404) {
          throw new Error((await res.json().catch(() => ({}))).error || `Could not delete leg ${id}`);
        }
      }
      const removedCount = removedIds.length;
      setRemovedIds([]);
      setSaveMsg(removedCount
        ? `All strategies updated. ${removedCount} removed leg${removedCount > 1 ? "s" : ""} deleted. Redirecting…`
        : "All strategies updated. Redirecting…");
      setTimeout(() => router.push("/options"), 1500);
    } catch (err) { setSaveErr(err.message); }
    finally { setSaving(false); }
  }

  async function saveAsNewCombined() {
    setSaving(true); setSaveMsg(null); setSaveErr(null);
    try {
      const newGroupId = `combined_${Date.now()}`;
      const ids = [];
      for (let i = 0; i < legs.length; i++) {
        const { id: _id, ...payload } = legs[i].form;
        const j = await fetch("/api/options/trades", {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ ...payload, group_id: newGroupId, leg_index: i, account_id: selectedAcct || undefined }),
        }).then((r) => r.json());
        if (!j.id) throw new Error(j.error || "Save failed");
        ids.push(j.id);
      }
      setSaveMsg(`Saved as new combined group (${ids.length} legs). Redirecting…`);
      setTimeout(() => router.push("/options"), 1800);
    } catch (err) { setSaveErr(err.message); }
    finally { setSaving(false); }
  }

  return (
    <div className="min-h-screen bg-slate-50">
      <header className="flex h-16 items-center gap-3 border-b border-slate-200 bg-white px-6 flex-wrap">
        <button onClick={() => router.back()} className="text-sm text-slate-400 hover:text-slate-700 mr-1">←</button>
        <h1 className="text-xl font-bold text-slate-800">
          {isEditMode ? "Edit Combined Strategy" : "Combined Strategy Simulator"}
        </h1>
        <div className="flex items-center gap-1.5 flex-wrap">
          {legDisplayOrder.map((idx, pos) => (
            <span key={idx} className={`rounded-full px-3 py-0.5 text-xs font-bold border ${LEG_STYLES[legs[idx].type].badge}`}>
              {pos > 0 && <span className="mr-1.5 text-slate-300">+</span>}{legs[idx].type}
            </span>
          ))}
        </div>
        {isEditMode && (
          <span className="ml-auto rounded-full bg-violet-100 px-3 py-0.5 text-xs font-bold text-violet-700">
            Editing group: {editGroup}
          </span>
        )}
      </header>

      {/* ── Account bar ── */}
      <div className="flex items-center gap-3 border-b border-slate-100 bg-white px-6 py-3 flex-wrap shadow-sm">
        <label className="text-sm font-semibold text-slate-600 whitespace-nowrap">Exchange Account</label>
        <select
          value={selectedAcct}
          onChange={e => {
            setSelectedAcct(e.target.value);
            if (typeof window !== "undefined") localStorage.setItem("options_last_account", e.target.value);
          }}
          className="flex-1 min-w-48 rounded-lg border border-slate-200 px-3 py-2 text-sm focus:border-blue-500 focus:outline-none"
        >
          <option value="">— Manual entry (no live data) —</option>
          {accounts.map(a => (
            <option key={a.id} value={a.id}>
              {a.name} · {a.exchange}{a.testnet ? " (Testnet)" : ""}
            </option>
          ))}
        </select>
        <a href="/accounts" target="_blank"
          className="text-xs text-blue-600 hover:underline whitespace-nowrap">
          Manage Accounts
        </a>
        <button
          onClick={refreshAllLegs}
          disabled={refreshingAll || !selectedAcct}
          className="rounded-lg border border-blue-200 bg-blue-50 px-3 py-2 text-xs font-semibold text-blue-700 hover:bg-blue-100 disabled:opacity-50 transition-colors whitespace-nowrap"
        >
          {refreshingAll ? "⏳ Refreshing…" : "↺ Refresh Live (All Legs)"}
        </button>
        <div>
          <label className="mb-1 block text-xs font-medium text-slate-500">Target PnL ($)</label>
          <input
            type="number" step="any" min="0" placeholder="e.g. 10"
            value={comboTargetPnl}
            onChange={e => setComboTargetPnl(e.target.value)}
            className="w-28 rounded-lg border border-slate-200 px-3 py-2 text-sm focus:border-blue-500 focus:outline-none"
          />
        </div>
        {!!(legs[0]?.form.token && !/_USDC$|_USDT$/i.test(legs[0].form.token)) && (
          <div>
            <label className="mb-1 block text-xs font-medium text-slate-500">Monitor</label>
            <select
              value={comboMonitorMode}
              onChange={e => setComboMonitorMode(e.target.value)}
              title="Coin Equity Only: ignores the USDC/futures-hedge side entirely. Combined: sums coin + USDC equity, like the original behavior."
              className="rounded-lg border border-slate-200 px-3 py-2 text-sm focus:border-blue-500 focus:outline-none"
            >
              <option value="coin">Coin Equity Only</option>
              <option value="combined">Combined (Coin + USDC)</option>
            </select>
          </div>
        )}
        <button
          onClick={handleExecuteOnly}
          disabled={executing || comboAcStarting || !selectedAcct}
          title="Place all legs only — no Booking PnL Target needed. Start the monitor separately whenever you're ready."
          className="rounded-lg bg-slate-700 px-5 py-2 text-sm font-bold text-white hover:bg-slate-800 disabled:opacity-50 transition-colors whitespace-nowrap"
        >
          {executing && !comboAutoCloseAfterEntry
            ? `Executing ${legs.length} legs…`
            : alpacaAcct
              ? `Execute on Alpaca (${legs.length} legs)`
              : `Execute (${legs.length} legs)`}
        </button>
        <button
          onClick={handleExecuteAndAutoClose}
          disabled={executing || comboAcStarting || !selectedAcct || alpacaAcct}
          title={alpacaAcct ? "Auto-Close is Deribit only — close an Alpaca position from Positions" : undefined}
          className="rounded-lg bg-orange-600 px-5 py-2 text-sm font-bold text-white hover:bg-orange-700 disabled:opacity-50 transition-colors whitespace-nowrap"
        >
          {executing && comboAutoCloseAfterEntry ? `Executing ${legs.length} legs in parallel…` : comboAcStarting ? "Starting Monitor…" : `⚡ Execute + Auto-Close (${legs.length} legs)`}
        </button>
        {comboEntryPhase === "running" && !alpacaAcct && (
          <button onClick={cancelComboExecute}
            className="rounded-lg bg-red-600 px-5 py-2 text-sm font-bold text-white shadow hover:bg-red-700 whitespace-nowrap">
            ■ STOP
          </button>
        )}
        {executing && alpacaAcct && (
          <span className="text-xs text-slate-500 whitespace-nowrap">
            Placing on Alpaca — cannot be stopped from here; cancel on Alpaca if needed.
          </span>
        )}
        {isEditMode && !comboAcJob?.job && (
          <button
            onClick={startMonitorForExisting}
            disabled={comboAcStarting || executing || !selectedAcct || !(parseFloat(comboTargetPnl) > 0)}
            title="Starts monitoring this ALREADY-open position using its saved entry prices — places no new orders"
            className="rounded-lg border border-blue-200 bg-blue-50 px-4 py-2 text-xs font-semibold text-blue-700 hover:bg-blue-100 disabled:opacity-50 transition-colors whitespace-nowrap"
          >
            {comboAcStarting ? "Starting…" : "▶ Start Monitor Only (no new orders)"}
          </button>
        )}
      </div>

      {(executeError || comboAcError) && (
        <div className="mx-6 mt-3 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">{executeError || comboAcError}</div>
      )}
      {alpacaRun && (
        <div className={`mx-6 mt-3 rounded-lg border px-4 py-3 text-sm space-y-2 ${
          alpacaRun.ok ? "border-emerald-200 bg-emerald-50 text-emerald-800"
          : alpacaRun.unhedged ? "border-red-400 bg-red-50 text-red-800"
                       : "border-amber-300 bg-amber-50 text-amber-900"}`}>
          <p className="font-semibold">
            {alpacaRun.ok ? "Structure opened on Alpaca"
             : alpacaRun.unhedged ? "⚠ The options are ON and UNHEDGED"
             : "The run stopped part-way"}
            <span className={`ml-2 rounded px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-wide ${
              alpacaRun.paper === false
                ? "bg-red-600 text-white"
                : "bg-slate-200 text-slate-700"}`}>
              {alpacaRun.paper === false ? "live money" : "paper"}
            </span>
          </p>
          {/* What is actually ON the account. This is the line that matters
              when the run stopped: those orders are real positions, and
              clicking Execute again would place the filled ones a second
              time. */}
          {alpacaRun.placed?.length > 0 ? (
            <div className="space-y-0.5">
              <p className="text-xs font-semibold uppercase tracking-wide opacity-70">
                On the account now
              </p>
              {alpacaRun.placed.map((o, i) => (
                <div key={i} className="text-xs font-mono">
                  {o.label}{o.symbol ? ` ${o.symbol}` : ""} x{o.qty}
                  {o.want != null ? ` — wanted ${o.want}` : ""}
                  {o.avg != null ? `, filled ${o.avg}` : ", no fill price reported"}
                  {o.note ? ` — ${o.note}` : ""}
                </div>
              ))}
            </div>
          ) : (
            <p className="text-xs">Nothing reached the account.</p>
          )}
          {!alpacaRun.ok && alpacaRun.placed?.length > 0 && (
            <p className="text-xs font-semibold">
              Those legs are open. Executing again would place them a second time — close or
              finish the structure from Positions, or on Alpaca, before re-running.
            </p>
          )}
        </div>
      )}
      {executeResult && comboEntryPhase === "done" && (
        <div className="mx-6 mt-3 rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-700 space-y-1">
          <p className="font-semibold">All Legs Executed Successfully</p>
          {executeResult.map((r, i) => (
            <div key={i} className="text-xs">
              <span className="font-medium">Leg {i + 1} ({r.legType})</span>
              {r.optInst && <span> · Opt {r.optInst} @ {r.optFillPrice != null ? `$${r.optFillPrice.toFixed(4)}` : "—"}</span>}
              {r.futInst && r.futQty !== 0 && <span> · Fut {r.futInst} @ {r.futFillPrice != null ? `$${r.futFillPrice}` : "—"}</span>}
            </div>
          ))}
        </div>
      )}
      {comboEntryLogs.length > 0 && (
        <div className="mx-6 mt-3 rounded-lg bg-slate-900 p-3 max-h-40 overflow-y-auto font-mono text-xs text-slate-300 space-y-0.5">
          {comboEntryLogs.map((l, i) => (
            <div key={i} className={
              l.includes("failed") || l.includes("Error") ? "text-red-400"
              : l.includes("filled") || l.includes("Filled") ? "text-emerald-400"
              : l.includes("→") ? "text-yellow-300"
              : ""
            }>{l}</div>
          ))}
        </div>
      )}

      {/* ── Combo Auto-Close status ── */}
      {comboAcJob?.job && (
        <div className="mx-6 mt-3 rounded-xl border border-blue-200 bg-white p-4 shadow-sm space-y-3">
          <div className="flex items-center gap-2 flex-wrap">
            <h3 className="text-sm font-bold text-slate-800">Combo Auto-Close — Job #{comboAcJob.job.id}</h3>
            <span className={`rounded-full px-2.5 py-0.5 text-xs font-bold border ${
              comboAcJob.job.status === "completed" ? "bg-emerald-100 text-emerald-700 border-emerald-200"
              : comboAcJob.job.status === "failed"  ? "bg-red-100 text-red-700 border-red-200"
              : comboAcJob.job.status === "stopped" ? "bg-slate-100 text-slate-500 border-slate-200"
              : "bg-orange-100 text-orange-700 border-orange-200 animate-pulse"
            }`}>
              {comboAcJob.job.status.toUpperCase()}
            </span>
          </div>

          {comboAcJob.job.last_equity_usd != null && (() => {
            const pnl = parseFloat(comboAcJob.job.last_equity_usd) - parseFloat(comboAcJob.job.initial_total_usd);
            const tgt = parseFloat(comboAcJob.job.target_pnl);
            const pct = tgt > 0 ? Math.min(100, Math.max(0, (pnl / tgt) * 100)) : 0;
            return (
              <div className="space-y-1">
                <div className="flex justify-between text-xs text-slate-500">
                  <span>Initial: ${parseFloat(comboAcJob.job.initial_total_usd).toFixed(2)}</span>
                  <span className={`font-bold ${pnl >= 0 ? "text-emerald-600" : "text-red-600"}`}>
                    PnL: {pnl >= 0 ? "+" : ""}${pnl.toFixed(2)} / +${tgt.toFixed(2)} target
                  </span>
                </div>
                <div className="h-2 rounded-full bg-slate-200 overflow-hidden">
                  <div className="h-full rounded-full bg-emerald-500 transition-all duration-500" style={{ width: `${pct}%` }} />
                </div>
              </div>
            );
          })()}

          {comboAcJob.legs?.length > 0 && (
            <div className="space-y-1 text-xs text-slate-600">
              {comboAcJob.legs.map(leg => (
                <div key={leg.id} className="flex items-center gap-2">
                  <span className="font-medium">Leg {leg.leg_index + 1} ({leg.leg_type || "?"}):</span>
                  <span>{leg.opt_instrument}</span>
                  <span className={leg.opt_done ? "text-emerald-600" : "text-slate-400"}>{leg.opt_done ? "✓ opt closed" : "opt pending"}</span>
                  {leg.fut_instrument && (
                    <span className={leg.fut_done ? "text-emerald-600" : "text-slate-400"}>{leg.fut_done ? "✓ fut closed" : "fut pending"}</span>
                  )}
                </div>
              ))}
            </div>
          )}

          {["active", "closing"].includes(comboAcJob.job.status) && (
            <button onClick={stopComboAutoClose}
              className="rounded-lg border border-red-200 bg-red-50 px-4 py-1.5 text-xs font-semibold text-red-600 hover:bg-red-100 transition-colors">
              ■ Stop Combo Auto-Close
            </button>
          )}

          {comboAcJob.job.logs?.length > 0 && (
            <div className="rounded-lg bg-slate-900 p-3 max-h-40 overflow-y-auto font-mono text-xs text-slate-300 space-y-0.5">
              {[...comboAcJob.job.logs].reverse().map((l, i) => (
                <div key={i} className={
                  l.includes("TARGET") || l.includes("filled") || l.includes("Complete") ? "text-emerald-400"
                  : l.includes("error") || l.includes("Error") ? "text-red-400"
                  : ""
                }>{l}</div>
              ))}
            </div>
          )}
        </div>
      )}

      {loadErr && (
        <div className="mx-6 mt-4 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">{loadErr}</div>
      )}

      <div className="p-4 sm:p-6 space-y-6">
        {/* ── Chain picker ──
            Where the structure is built. The cards below are still the full
            editor -- distances, the futures hedge, dates -- but a contract is
            chosen here, by its price, rather than typed in three fields. */}
        <div className="space-y-3">
          <OptionChainGrid
            accountId={selectedAcct}
            token={chainToken}
            expiry={chainExpiry}
            expiries={chainExpiries}
            onExpiryChange={setChainExpiry}
            tokenControl={
              <TokenSelect accountId={selectedAcct} value={chainToken}
                onChange={changeCoin} />
            }
            picked={picked}
            onPick={pickFromChain}
            onQuotes={setChainQuotes}
          />
          <SelectedLegsStrip
            legs={stripLegs}
            lotSize={lotSize}
            onAdd={addLeg}
            onChange={stripChange}
            onSide={(idx, side) => changeLegType(idx, `${(legs[idx]?.type || "CALL LONG").split(" ")[0]} ${side}`)}
            onRemove={(idx) => removeLeg(idx)}
            onMove={moveLeg}
          />

          {/* What belongs to the structure rather than to any one leg. One row
              of six, instead of the same six repeated on four cards. */}
          <div className="rounded-xl border border-slate-100 bg-slate-50 px-3 py-2">
            <p className="mb-2 text-xs font-bold uppercase tracking-wide text-slate-700">Structure</p>
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-6">
              <Field label="Entry Date"><input type="date" {...shared("entry_date")} className={barInput} /></Field>
              <Field label="Investment"><input type="number" step="any" {...shared("investment")} className={barInput} /></Field>
              <Field label="Fut Qty"><input type="number" step="any" {...shared("fut_qty")} className={barInput} /></Field>
              <Field label="Fut Entry Price"><input type="number" step="any" {...shared("fut_entry_price")} className={barInput} /></Field>
              <Field label="Upside Distance"><input type="number" step="any" {...shared("upside_distance")} className={barInput} /></Field>
              <Field label="Down Distance"><input type="number" step="any" {...shared("down_distance")} className={barInput} /></Field>
            </div>
          </div>

          {/* Closing out. These are what a structure actually finished on
              rather than what it was projected to make, so they are entered
              rather than derived. */}
          <div className="rounded-xl border border-slate-100 bg-slate-50 px-3 py-2">
            <p className="mb-2 text-xs font-bold uppercase tracking-wide text-slate-700">On close</p>
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-5">
              <Field label="Status">
                <select value={legs[masterLegIdx]?.form.status ?? "open"}
                  onChange={(e) => setStatus(e.target.value)} className={barInput}>
                  <option value="open">Open</option>
                  <option value="closed">Closed</option>
                </select>
              </Field>
              <Field label="End Date"><input type="date" {...shared("end_date")} className={barInput} /></Field>
              <Field label="Options PnL"><input type="number" step="any" {...closingPnl("opt_pnl")} className={barInput} /></Field>
              <Field label="Futures PnL"><input type="number" step="any" {...closingPnl("fut_pnl")} className={barInput} /></Field>
              {/* Read-only on purpose: it is the sum of the two beside it, so
                  a typed value could only ever disagree with them. */}
              <Field label="Booked PnL (auto)">
                <input type="number" step="any" readOnly disabled
                  value={legs[masterLegIdx]?.form.net_booked_pnl ?? ""}
                  className={`${barInput} cursor-not-allowed bg-slate-100 font-semibold`} />
              </Field>
            </div>
          </div>
        </div>

        {/* ── Combined Net PnL ── */}
        <div className="rounded-xl border border-slate-200 bg-white p-6 shadow-sm">
          <h2 className="mb-5 text-base font-bold text-slate-800">
            Combined Net PnL
            <span className="ml-2 text-sm font-normal text-slate-400">({legs.map((l) => l.type).join(" + ")})</span>
          </h2>

          {/* No MM PL card: market-making is no longer part of an options
              strategy, so the figure could only ever be whatever an older row
              happened to have stored and zero for everything new. */}
          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-4 mb-6">
            <SummaryCard label="Total Investment" value={fmtCcy(totalInvestment)} color="blue" />
            <SummaryCard label="Booked PnL"       value={fmtCcy(bookedPnl)}       color={bookedPnl >= 0 ? "green" : "red"} />
            <SummaryCard label="Combined APY"     value={combinedApy != null ? `${combinedApy.toFixed(2)}%` : "—"} color="purple" />
            <SummaryCard label="Total Theta"      value={fmtCcy(combinedTotalTheta)}  color={combinedTotalTheta  >= 0 ? "green" : "red"} />
            <SummaryCard label="Per Day Theta"    value={fmtCcy(combinedPerDayTheta)} color={combinedPerDayTheta >= 0 ? "green" : "red"} />
          </div>

          {/* The strategy header: what each side cost to put on, what it has
              made since, and the prices those figures come from. One grid and
              one card component, so they read as one row rather than three
              sets of hand-written classes. */}
          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-4 mb-6">
              {/* Entry. Reading it off the leg cards meant subtracting two
                  numbers sitting in different columns. */}
              {[spreads.call, spreads.put].filter(Boolean).map((sp) => (
                <SummaryCard key={sp.side}
                  label={`${sp.side === "CALL" ? "Call" : "Put"} Spread`}
                  value={<>
                    {fmtOpt(Math.abs(sp.net))}
                    <span className="ml-1.5 text-[11px] font-semibold uppercase text-slate-400">{sp.kind}</span>
                  </>}
                  sub={`long ${fmtOpt(sp.long)} − short ${fmtOpt(sp.short)}`} />
              ))}

              {/* Live, for an open structure: what each spread and the hedge
                  have made since they were put on, and the strategy's net --
                  options plus futures, which is the only net worth a card.
                  Blank until every leg of a side has a two-sided quote: a
                  half-priced spread is not a figure. */}
              {canPoll && (live?.call || live?.put || live?.fut) && [
                { label: "Call PNL", value: live.call?.pnl, part: live.call },
                { label: "Put PNL", value: live.put?.pnl, part: live.put },
                { label: "Futures PNL", value: live.fut?.pnl, part: live.fut ? { live: live.fut.live, entry: null, qty: live.fut.qty } : null },
              ].map((c) => (
                <SummaryCard key={c.label} live label={c.label}
                  color={c.value == null ? undefined : c.value < 0 ? "red" : "green"}
                  value={c.value == null ? "—" : fmtCcy(c.value)}
                  sub={c.part
                    ? (c.part.entry === null
                        ? `underlying ${fmtOpt(c.part.live)} × ${c.part.qty}`
                        // Both legs quoted at nothing: the spread is at its
                        // floor and this figure has stopped moving. Said
                        // plainly, because a number that is final looks
                        // exactly like one that is merely current -- and
                        // which it is decides whether there is anything left
                        // to do about it.
                        : c.part.settled
                          ? `spread settled at 0 — ${c.part.entry < 0 ? "credit kept" : "debit lost"} in full × ${c.part.qty}`
                          : `${fmtOpt(c.part.live)} now vs ${fmtOpt(c.part.entry)} in × ${c.part.qty}`)
                    : (c.at && liveAt ? liveAt.toLocaleTimeString() : null)} />
              ))}

              {/* The prices those figures are worked out from. Quotes, not
                  profits, so they keep the neutral value colour -- a call
                  spread sold for a credit is a negative number and nothing is
                  wrong with it. */}
              {canPoll && [
                { label: "Live Call Spread", value: live?.call?.live, sub: live?.call ? `entry ${px(live.call.entry)}` : null },
                { label: "Live Put Spread",  value: live?.put?.live,  sub: live?.put ? `entry ${px(live.put.entry)}` : null },
                { label: "Futures Live Price", value: liveFut,
                  sub: [legs[0]?.form.token, futEntryShown != null ? `entry ${px(futEntryShown)}` : null].filter(Boolean).join(" · ") || null },
              ].map((c) => (
                <SummaryCard key={c.label} live label={c.label} value={px(c.value)} sub={c.sub} />
              ))}

              {/* Net last, and last for a reason beyond being the total.
                  These cards flow in source order across a five-wide grid, so
                  where each one lands is decided by how many come before it.
                  With Net sitting after Futures PNL it took the first slot of
                  the second row, pushing Live Call Spread under Put Spread
                  and Live Put Spread under Call PNL -- every live price one
                  column off from the entry it belongs to, which is exactly
                  the pairing a reader is looking for. Moved to the end, the
                  two live spreads fall under their own entry cards. */}
              {canPoll && (live?.call || live?.put || live?.fut) && (
                <SummaryCard live label="Net PNL"
                  color={live.total == null ? undefined : live.total < 0 ? "red" : "green"}
                  value={live.total == null ? "—" : fmtCcy(live.total)}
                  sub={liveAt ? liveAt.toLocaleTimeString() : null} />
              )}

              {canPoll && liveErr && (
                <div className="rounded-xl border border-amber-200 bg-amber-50 p-4">
                  <p className="mb-1 text-xs font-medium uppercase tracking-wide text-amber-700">Live PNL</p>
                  <p className="text-[11px] text-amber-800">{liveErr}</p>
                </div>
              )}
            </div>

          {/* Scenario clock. Only the Black-Scholes rows move with it — the
              "Net ... Pnl Expiry" figures in the blocks below are expiry
              payoffs and have no time value to decay, so they are unaffected
              by design. The live cards above do not move with it either: they
              are quotes, and a quote has no future day. */}
          <div className="mb-4 rounded-lg border border-indigo-100 bg-indigo-50/60 px-4 py-3">
            <div className="flex flex-wrap items-center gap-3">
              <span className="text-xs font-semibold uppercase tracking-wide text-indigo-700">Scenario day</span>
              <input
                type="range" min="0" max={Math.max(0, maxDte)} step="1"
                value={Math.min(bsDaysFwd, maxDte)}
                onChange={(e) => setBsDaysFwd(Number(e.target.value))}
                className="h-1.5 flex-1 min-w-[140px] cursor-pointer accent-indigo-600"
                disabled={maxDte <= 0}
              />
              <input
                type="number" min="0" max={Math.max(0, maxDte)} step="1"
                value={bsDaysFwd}
                onChange={(e) => setBsDaysFwd(Math.max(0, Math.min(maxDte, Number(e.target.value) || 0)))}
                className="w-20 rounded-lg border border-indigo-200 px-2 py-1 text-sm focus:border-indigo-500 focus:outline-none"
                disabled={maxDte <= 0}
              />
              <span className="text-xs font-semibold text-indigo-700 whitespace-nowrap">
                {bsDaysFwd <= 0 ? "Today" : bsDaysFwd >= maxDte ? "Expiry day" : `Day ${bsDaysFwd + 1}`}
                <span className="ml-1 font-normal text-indigo-400">
                  ({Math.max(0, maxDte - bsDaysFwd)} day{Math.max(0, maxDte - bsDaysFwd) === 1 ? "" : "s"} to expiry)
                </span>
              </span>
              {bsDaysFwd !== 0 && (
                <button type="button" onClick={() => setBsDaysFwd(0)}
                  className="rounded border border-indigo-200 bg-white px-2 py-1 text-xs font-medium text-indigo-600 hover:bg-indigo-50">
                  Reset to today
                </button>
              )}
            </div>
            <p className="mt-1.5 text-[11px] text-indigo-400">
              Rolls the clock forward with price held — the BS rows below show what the structure is worth after that much time decay.
            </p>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-6">
            <ScenarioBlock title="📈 Upside Scenario"   legs={legs} perLeg={upside.byLeg}   totals={upside}   scenario="up"   bsToday={bsUpsideCombined}   bsLabel={bsLabel} />
            <ScenarioBlock title="📉 Downside Scenario" legs={legs} perLeg={downside.byLeg} totals={downside} scenario="down" bsToday={bsDownsideCombined} bsLabel={bsLabel} />
          </div>

          {/* Side-by-side breakdown table */}
          <div className="mt-6 rounded-lg border border-slate-100 bg-slate-50 p-4 overflow-x-auto">
            <p className="text-xs font-semibold uppercase tracking-wide text-slate-400 mb-3">Side-by-Side Breakdown</p>
            <table className="w-full text-xs border-collapse">
              <thead>
                <tr className="border-b border-slate-200">
                  <th className="py-1.5 pr-4 text-left text-slate-400 font-semibold whitespace-nowrap">Metric</th>
                  {legs.map((l, i) => (
                    <th key={i} className={`py-1.5 px-3 text-right font-bold whitespace-nowrap ${LEG_STYLES[l.type].txt}`}>
                      Leg {i+1} · {l.type}
                    </th>
                  ))}
                  <th className="py-1.5 pl-3 text-right font-bold text-slate-700 whitespace-nowrap">Combined</th>
                </tr>
              </thead>
              <tbody>
                {[
                  { label: "Total Theta",       key: "total_theta_gain_loss",      total: combinedTotalTheta,  bold: true },
                  { label: "Per Day Theta",     key: "per_day_theta_gain_loss",    total: combinedPerDayTheta, bold: true },
                  { label: "Upside Opt PnL",    key: "upside_opt_pnl",             total: upside.opt   },
                  { label: "Down Opt PnL",       key: "down_opt_pnl",               total: downside.opt },
                  { label: "Upside Fut PnL",     key: "upside_fut_pnl",             total: upside.fut   },
                  { label: "Down Fut PnL",       key: "downside_fut_pnl",           total: downside.fut },
                  { label: "MM Loss",            key: "total_mm_loss",              total: upside.mm    },
                  { label: "Est. Net (Up)",      key: "estimated_upside_net_pnl",   total: upside.net,   bold: true },
                  { label: "Est. Net (Down)",    key: "estimated_downside_net_pnl", total: downside.net, bold: true },
                ].map(({ label, key, total, bold }) => (
                  <tr key={key} className="border-b border-dashed border-slate-200">
                    <td className={`py-1.5 pr-4 whitespace-nowrap ${bold ? "font-bold text-slate-700" : "text-slate-400"}`}>{label}</td>
                    {deriveds.map((d, i) => (
                      <td key={i} className={`py-1.5 px-3 text-right font-semibold whitespace-nowrap ${n(d[key]) >= 0 ? "text-emerald-600" : "text-red-600"}`}>
                        {fmtCcy(d[key])}
                      </td>
                    ))}
                    <td className={`py-1.5 pl-3 text-right font-extrabold whitespace-nowrap ${total >= 0 ? "text-emerald-600" : "text-red-600"}`}>
                      {fmtCcy(total)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>

        {/* ── Action buttons ── */}
        <div className="rounded-xl border border-slate-200 bg-white p-6 shadow-sm">
          {isEditMode ? (
            <div className="space-y-4">
              <div>
                <h3 className="text-sm font-bold text-slate-800">Edit Combined Strategy</h3>
                <p className="text-xs text-slate-400 mt-0.5">Update all legs, or save as a brand-new combined group.</p>
              </div>
              {/* Removing a card does not touch the database until Update is
                  pressed, so the deletion is stated before it happens. */}
              {removedIds.length > 0 && (
                <div className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-xs text-amber-800">
                  <span className="font-semibold">
                    {removedIds.length} leg{removedIds.length > 1 ? "s" : ""} removed.
                  </span>{" "}
                  Update Strategy deletes {removedIds.length > 1 ? "them" : "it"} permanently.
                  Add as New Strategy leaves the original group as it is, and leaving this
                  page without saving keeps every leg.
                </div>
              )}
              <div className="flex flex-wrap gap-3">
                <button onClick={updateStrategies} disabled={saving}
                  className="flex items-center gap-2 rounded-lg bg-violet-600 px-6 py-3 text-sm font-bold text-white hover:bg-violet-700 disabled:opacity-60 transition-colors whitespace-nowrap">
                  {saving ? <Spinner /> : <SaveIcon />} Update Strategy
                </button>
                <button onClick={saveAsNewCombined} disabled={saving}
                  className="flex items-center gap-2 rounded-lg bg-emerald-600 px-6 py-3 text-sm font-bold text-white hover:bg-emerald-700 disabled:opacity-60 transition-colors whitespace-nowrap">
                  {saving ? <Spinner /> : <PlusIcon />} Add as New Strategy
                </button>
              </div>
            </div>
          ) : (
            <div className="flex flex-col sm:flex-row sm:items-center gap-4">
              <div className="flex-1">
                <h3 className="text-sm font-bold text-slate-800">Save as Combined Strategy</h3>
                <p className="text-xs text-slate-400 mt-0.5">
                  Creates {legs.length} records — {legs.map((l, i) => (
                    <span key={i} className={`font-semibold ${LEG_STYLES[l.type].txt}`}>{i > 0 ? " + " : ""}{l.type}</span>
                  ))} — linked together.
                </p>
              </div>
              <button onClick={saveStrategies} disabled={saving}
                className="flex items-center gap-2 rounded-lg bg-blue-600 px-6 py-3 text-sm font-bold text-white hover:bg-blue-700 disabled:opacity-60 transition-colors whitespace-nowrap">
                {saving ? <Spinner /> : <SaveIcon />} Save All {legs.length} Legs
              </button>
            </div>
          )}

          {saveMsg && <div className="mt-4 rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-700">{saveMsg}</div>}
          {saveErr && <div className="mt-4 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">{saveErr}</div>}
        </div>
      </div>
    </div>
  );
}

export default function CombinedSimulator() {
  return (
    <Suspense fallback={<div className="p-4 sm:p-6 text-sm text-slate-400">Loading…</div>}>
      <SimulatorInner />
    </Suspense>
  );
}

/* ── Leg Card ─────────────────────────────────────────── */


/* ── Sub-components ──────────────────────────────────── */



// `sub` is a working line under the figure; `live` adds the ticking dot.
// Everything in the strategy header goes through here rather than carrying its
// own classes -- the tinted cards it replaced were washing out white in dark
// mode, because a tint at partial opacity is a token of its own and the dark
// stylesheet only remaps the solid ones.
function SummaryCard({ label, value, color, sub, live }) {
  const cls = { blue:"text-blue-600", green:"text-emerald-600", red:"text-red-600", purple:"text-purple-600" }[color] || "text-slate-700";
  return (
    <div className="rounded-xl border border-slate-100 bg-slate-50 p-4">
      <p className="mb-1 flex items-center gap-1.5 text-xs font-medium text-slate-400">
        {live && (
          <span className="relative flex h-2 w-2 shrink-0">
            <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-400 opacity-75" />
            <span className="relative inline-flex h-2 w-2 rounded-full bg-emerald-500" />
          </span>
        )}
        {label}
      </p>
      <p className={`text-xl font-bold ${cls}`}>{value}</p>
      {sub && <p className="mt-0.5 text-[10px] leading-snug text-slate-400">{sub}</p>}
    </div>
  );
}

function ScenarioBlock({ title, legs, perLeg, totals, scenario, bsToday, bsLabel = "Today BS" }) {
  return (
    <div className="rounded-lg border border-slate-100 bg-slate-50 p-4">
      <p className="text-xs font-bold text-slate-700 mb-3">{title}</p>
      {legs.map((l, i) => (
        <div key={i} className="flex justify-between py-1.5 border-b border-dashed border-slate-200">
          <span className={`text-xs ${LEG_STYLES[l.type].txt} font-semibold`}>Opt PnL — Leg {i+1} ({l.type})</span>
          <span className={`text-xs font-semibold ${perLeg[i]?.opt >= 0 ? "text-emerald-600" : "text-red-600"}`}>
            {fmtCcy(perLeg[i]?.opt)}
          </span>
        </div>
      ))}
      <div className="flex justify-between py-1.5 border-b border-dashed border-slate-200">
        <span className="text-xs text-slate-400">Fut PnL (combined)</span>
        <span className={`text-xs font-semibold ${totals.fut >= 0 ? "text-emerald-600" : "text-red-600"}`}>{fmtCcy(totals.fut)}</span>
      </div>
      <div className="flex justify-between py-1.5 border-b border-dashed border-slate-200">
        <span className="text-xs text-slate-400">Total MM Loss</span>
        <span className={`text-xs font-semibold ${totals.mm >= 0 ? "text-emerald-600" : "text-red-600"}`}>{fmtCcy(totals.mm)}</span>
      </div>
      <div className="flex justify-between pt-3 pb-1 border-b border-slate-200">
        <span className="text-sm font-bold text-slate-700">Net {scenario === "up" ? "Upside" : "Downside"} Pnl Expiry</span>
        <span className={`text-base font-extrabold ${totals.net >= 0 ? "text-emerald-600" : "text-red-600"}`}>{fmtCcy(totals.net)}</span>
      </div>
      {bsToday != null && (
        <>
          <div className="flex justify-between pt-2 pb-1 border-b border-dashed border-slate-200">
            <span className="text-xs font-semibold text-indigo-600">{bsLabel} Opt {scenario === "up" ? "Upside" : "Downside"}</span>
            <span className={`text-xs font-semibold ${bsToday >= 0 ? "text-emerald-600" : "text-red-600"}`}>{fmtCcy(bsToday)}</span>
          </div>
          <div className="flex justify-between py-1 border-b border-dashed border-slate-200">
            <span className="text-xs font-semibold text-indigo-600">{bsLabel} Fut {scenario === "up" ? "Upside" : "Downside"}</span>
            <span className={`text-xs font-semibold ${totals.fut >= 0 ? "text-emerald-600" : "text-red-600"}`}>{fmtCcy(totals.fut)}</span>
          </div>
          <div className="flex justify-between py-1 border-b border-dashed border-slate-200">
            <span className="text-xs font-semibold text-indigo-600">Total MM Loss</span>
            <span className={`text-xs font-semibold ${totals.mm >= 0 ? "text-emerald-600" : "text-red-600"}`}>{fmtCcy(totals.mm)}</span>
          </div>
          <div className="flex justify-between pt-2 pb-1 bg-indigo-50 -mx-4 px-4 rounded-b-lg mt-1">
            <span className="text-sm font-bold text-indigo-700">Today {scenario === "up" ? "Upside" : "Downside"} Pnl</span>
            <span className={`text-base font-extrabold ${(bsToday + totals.fut + totals.mm) >= 0 ? "text-emerald-600" : "text-red-600"}`}>{fmtCcy(bsToday + totals.fut + totals.mm)}</span>
          </div>
        </>
      )}
    </div>
  );
}

function Spinner() {
  return (
    <svg className="h-4 w-4 animate-spin" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
      <path d="M12 2v4M12 18v4M4.93 4.93l2.83 2.83M16.24 16.24l2.83 2.83M2 12h4M18 12h4M4.93 19.07l2.83-2.83M16.24 7.76l2.83-2.83" strokeLinecap="round"/>
    </svg>
  );
}

function SaveIcon() {
  return (
    <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
      <path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z" strokeLinejoin="round"/>
      <polyline points="17 21 17 13 7 13 7 21"/>
      <polyline points="7 3 7 8 15 8"/>
    </svg>
  );
}

function PlusIcon() {
  return (
    <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
      <circle cx="12" cy="12" r="10"/>
      <path d="M12 8v8M8 12h8" strokeLinecap="round"/>
    </svg>
  );
}

/* ── BS Strip (per-leg Black-Scholes PNL preview) ───── */


/* ── Formatters ──────────────────────────────────────── */

// Option premiums are quoted finer than dollars and cents: an exact mid of a
// 4.75/4.76 market is 4.755, and rounding it to 4.76 would leave the spread
// arithmetic on screen not adding up. Two decimals minimum so 1.8 reads 1.80.
function fmtOpt(v) {
  const num = Number(v);
  if (v === null || v === undefined || isNaN(num)) return "—";
  return `$${num.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 4 })}`;
}

function fmtCcy(v) {
  const num = Number(v);
  if (v === null || v === undefined || isNaN(num)) return "—";
  return `$${num.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function fmt(v, type) {
  const num = Number(v);
  if (v === null || v === undefined || isNaN(num)) return "—";
  if (type === "n") return num.toLocaleString(undefined, { maximumFractionDigits: 4 });
  return `$${num.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}
