"use client";

import { useEffect, useState, useMemo, useCallback, Fragment } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import StrategySelect from "./StrategySelect";
import useDataVersion from "../lib/useDataVersion";
import { strategyWindows, overlappingWindows, sharedBotDays } from "../lib/strategy-overlap";
import { botAccountFor } from "../lib/bot-account";
import { rotation, capitalForRange } from "../lib/capital";

/* ── Formatters ─────────────────────────────────────────── */
function pad(n) { return String(n).padStart(2, "0"); }

// Local YYYY-MM-DD from a JS Date — avoids UTC shift on toISOString (IST bug fix)
function localIso(d) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

// Robustly extract a YYYY-MM-DD in LOCAL time from any date value.
// Handles: "YYYY-MM-DD", "YYYY-MM-DD HH:MM:SS", "YYYY-MM-DDTHH:MM:SS.sssZ" (UTC ISO).
// When the DB pool lacks dateStrings:true, mysql2 serialises DATE as UTC ISO like
// "2026-06-23T18:30:00.000Z" (IST midnight June 24 → UTC June 23). new Date() + localIso
// converts that UTC instant back to the correct local day (June 24).
function toLocalDateStr(d) {
  if (!d) return null;
  const s = String(d);
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;          // already YYYY-MM-DD
  const dt = new Date(s.replace(" ", "T"));               // handles both space and T separator
  if (isNaN(dt)) return null;
  return localIso(dt);                                    // convert UTC instant → local date
}

// Display as DD-MM-YYYY
function fmt(d) {
  if (!d) return "—";
  const local = toLocalDateStr(d);
  if (!local) return "—";
  const [y, m, day] = local.split("-");
  return `${day}-${m}-${y}`;
}


function fmtCcy(v) {
  const n = Number(v);
  if (v === null || v === undefined || v === "" || isNaN(n)) return "—";
  const abs = Math.abs(n);
  return `${n < 0 ? "-" : ""}$${abs.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function fmtNum(v, dec = 2) {
  const n = Number(v);
  if (v === null || v === undefined || v === "" || isNaN(n)) return "—";
  return n.toFixed(dec);
}

function fmtVol(v) {
  const n = Number(v);
  if (isNaN(n)) return "—";
  if (n >= 1_000_000) return `$${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000)     return `$${(n / 1_000).toFixed(2)}K`;
  return `$${n.toFixed(2)}`;
}


function fmtDate(d) {
  if (!d) return "—";
  const dt = new Date(String(d).replace(" ", "T"));
  if (isNaN(dt)) return String(d);
  return dt.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
}

function fmtVal(v, format) {
  if (v === null || v === undefined || v === "") return "—";
  if (format === "currency") return fmtCcy(v);
  if (format === "percent")  return `${Number(v).toFixed(2)}%`;
  if (format === "number")   return fmtNum(v, 4);
  return String(v);
}

function baseToken(token) { return token ? token.split("-")[0] : "—"; }

// Deribit SOL appears under two spellings in the options book: the current
// SOL_USDC, and older SOL-HFT1-/SOL-HDR- rows that reduce to a bare SOL. Same
// instrument, so they collapse to one label — otherwise the Deribit symbol
// list offers SOL and SOL_USDC as if they were different markets, and picking
// either shows half the history.
function canonToken(token) {
  const base = baseToken(token);
  return base === "SOL" ? "SOL_USDC" : base;
}

// The strategy's own result: futures PnL plus options PnL.
//
// net_booked_pnl no longer carries market-making — it is the grid bot's
// contribution, reported on the bot side from the entry log, and counting it
// here inflated every combined figure by exactly that amount. The stored
// column was migrated to match, so no subtraction is needed at read time; the
// market_making_pl column is kept only as a record of what earlier strategies
// booked.
function optionPnlOf(row) {
  return Number(row.net_booked_pnl || 0);
}

// The plain coin behind a canonical label, for composing bot account names.
function plainBase(canon) { return canon === "SOL_USDC" ? "SOL" : canon; }

// Resolve an options (coin, account) pair onto the bot row that runs it.
//
// Two naming schemes have to be bridged. Hyperliquid names the bot account and
// the options account alike (HYPER-USMARKETS) and puts the coin in
// token_symbol, so the pair matches directly. Deribit folds the coin into the
// bot account name — the options book's HFT1 on SOL_USDC is the bot's SOL-HFT1,
// and HIDDEN-ROAD is abbreviated to HIDDEN — so the composed "<COIN>-<ACCOUNT>"
// is matched against the bot account as a prefix, with the remainder required
// to break on a hyphen so HFT1 can never match HFT10.
//
// `rows` carry an uppercased `account` and a canonical `base`.
function findBotRow(rows, base, account) {
  const acct = String(account || "").toUpperCase();
  for (const r of rows) if (r.base === base && r.account === acct) return r;
  const composed = `${plainBase(base)}-${acct}`;
  for (const r of rows) {
    if (r.base !== base) continue;
    if (composed === r.account) return r;
    if (composed.startsWith(r.account) && composed[r.account.length] === "-") return r;
  }
  return null;
}

// Day index of a YYYY-MM-DD, so date ranges can be unioned as integers.
function dayIndex(dateStr) {
  const [y, m, d] = dateStr.split("-").map(Number);
  return Math.floor(Date.UTC(y, m - 1, d) / 86400000);
}

// Calendar days a set of strategies was live, counted ONCE per day.
//
// Summing each strategy's duration would count a day twice whenever two
// strategies overlapped, and a coin running four concurrent structures for a
// month would report 120 days out of 30 — which then divides into APY and
// quarters it. The union is what the capital was actually deployed for.
function activeDays(intervals, todayIdx) {
  const days = new Set();
  intervals.forEach(([from, to]) => {
    const a = dayIndex(from);
    const b = to ? dayIndex(to) : todayIdx;
    // A strategy opened and closed the same day still ran for a day.
    for (let d = a; d <= Math.max(a, b); d++) days.add(d);
  });
  return days;
}

// Annualised return: what this result would compound to over a year if the
// same capital kept earning at the same rate. Undefined without both a
// capital base and a period, so it reports nothing rather than guessing.
function apyOf(pnl, investment, days) {
  if (!investment || investment <= 0 || !days || days <= 0) return null;
  return (pnl / investment) * (365 / days) * 100;
}

// bot_entries spells the same instrument SOL-USDC-PERPETUAL, and the report
// matches it by prefix, so the canonical label is translated on the way out.
function botSymbolPrefix(sym) {
  return sym === "SOL_USDC" ? "SOL-USDC" : sym;
}

// A leg's direction, which the book keeps only in the sign of its quantity:
// 400 is bought, -400 is sold. The option type alone cannot say it, so a four
// leg structure read as PUT, PUT, CALL, CALL and the two spreads in it were
// indistinguishable from four legs the same way round.
//
// Returns the type alone when the quantity says nothing -- an unfilled leg is
// not yet long or short, and guessing would be worse than leaving it open.
function legDirection(leg) {
  const qty = Number(leg?.opt_entry_qty);
  if (!Number.isFinite(qty) || qty === 0) return null;
  return qty < 0 ? "SHORT" : "LONG";
}

function legTypeLabel(leg) {
  const type = String(leg?.option_type || "").toUpperCase();
  if (!type) return "—";
  const dir = legDirection(leg);
  return dir ? `${type} ${dir}` : type;
}

/* ── Options input fields to display ───────────────────── */

const OPT_FIELDS = [
  { key: "token",              label: "Token",              fmt: "text" },
  { key: "option_type",        label: "Option Type",        fmt: "text" },
  { key: "options_strike",     label: "Strike Price",       fmt: "currency" },
  { key: "expiry",             label: "Expiry Date",        fmt: "date" },
  { key: "entry_date",         label: "Entry Date",         fmt: "date" },
  { key: "end_date",           label: "Exit Date",          fmt: "date" },
  { key: "status",             label: "Status",             fmt: "text" },
  { key: "investment",         label: "Investment",         fmt: "currency" },
  { key: "opt_entry_qty",      label: "Opt Entry Qty",      fmt: "number" },
  { key: "opt_entry_price",    label: "Opt Entry Price",    fmt: "currency" },
  { key: "opt_exit_price",     label: "Opt Exit Price",     fmt: "currency" },
  { key: "fut_qty",            label: "Fut Qty",            fmt: "number" },
  { key: "fut_entry_price",    label: "Fut Entry Price",    fmt: "currency" },
  { key: "fut_exit_price",     label: "Fut Exit Price",     fmt: "currency" },
  { key: "upside_distance",    label: "Upside Distance",    fmt: "number" },
  { key: "down_distance",      label: "Down Distance",      fmt: "number" },
  { key: "basket_distance",    label: "Basket Distance",    fmt: "number" },
  { key: "basket_loss",        label: "Basket Loss",        fmt: "currency" },
  { key: "total_baskets",      label: "Total Baskets",      fmt: "number" },
  { key: "total_mm_loss",      label: "Total MM Loss",      fmt: "currency" },
  { key: "net_booked_pnl",     label: "Net Booked PNL",     fmt: "currency" },
  { key: "market_making_pl",   label: "Market Making PL",   fmt: "currency" },
];

/* ── The bot's configuration sheet ─────────────────────── */
const BOT_PARAM_FIELDS = [
  { key: "investment",             label: "Investment",            fmt: "currency" },
  { key: "entry_futures",          label: "Entry Futures",         fmt: "currency" },
  { key: "entry_futures_price",    label: "Entry Futures Price",   fmt: "currency" },
  { key: "bot_entry_price",        label: "Bot Entry Price",       fmt: "currency" },
  { key: "market_making_qty",      label: "Market Making Qty",     fmt: "number" },
  { key: "average_spread",         label: "Average Spread",        fmt: "currency" },
  { key: "target_spread",          label: "Target Spread",         fmt: "currency" },
  { key: "basket_distance",        label: "Basket Distance",       fmt: "currency" },
  { key: "total_distance",         label: "Total Distance",        fmt: "currency" },
  { key: "total_steps",            label: "Total Steps",           fmt: "number" },
  { key: "per_step_qty",           label: "Per Step Qty",          fmt: "number" },
  { key: "rtp_value",              label: "RTP Value",             fmt: "number" },
  { key: "total_baskets_one_side", label: "Total Baskets (1 Side)",fmt: "number" },
  { key: "basket_loss",            label: "Basket Loss",           fmt: "currency" },
  { key: "total_baskets",          label: "Total Baskets",         fmt: "number" },
  { key: "daily_loss",             label: "Daily Loss",            fmt: "currency" },
  { key: "basket_max_qty",         label: "Basket Max Qty",        fmt: "number" },
  { key: "upper_limit",            label: "Upper Limit",           fmt: "currency" },
  { key: "lower_limit",            label: "Lower Limit",           fmt: "currency" },
];


/* ── Page ────────────────────────────────────────────────── */
/**
 * Both halves of the options reporting, mounted one at a time.
 *
 * They were tabs of one page and still share everything that matters -- the
 * trade list, the account maps, the live-data refresh -- so they stay one
 * component and the route picks the half: /options/analysis for a single
 * strategy, /options/summary for the book.
 *
 * @param view "analysis" or "cumulative"
 */
export default function OptionsAnalysis({ view = "analysis" }) {
  const router = useRouter();
  // Kept under the old name so the body reads unchanged, but it is now fixed
  // by the route rather than switched on the page.
  const activeTab = view;
  const [allTrades,       setAllTrades]       = useState([]);
  const [selectedId,      setSelectedId]      = useState("");
  const [trade,           setTrade]           = useState(null);
  const [loadingTrade,    setLoadingTrade]    = useState(false);

  const [filterToken,    setFilterToken]    = useState("all");
  const [filterStatus,   setFilterStatus]   = useState("all");
  const [filterDateFrom, setFilterDateFrom] = useState("");
  const [filterDateTo,   setFilterDateTo]   = useState("");

  const [selectedAccount, setSelectedAccount] = useState("");
  const [botData,         setBotData]         = useState(null);
  const [loadingBot,      setLoadingBot]      = useState(false);
  const [loadingList,     setLoadingList]     = useState(true);
  const [error,           setError]           = useState(null);

  // Cumulative report
  const [cumFrom,    setCumFrom]    = useState("");
  const [cumTo,      setCumTo]      = useState("");
  const [cumSymbol,  setCumSymbol]  = useState("all");
  const [cumAccount, setCumAccount] = useState("all");
  const [cumExchange, setCumExchange] = useState("all");
  // Exchange metadata for the bot side. The cumulative report reads
  // bot_entries, so its exchange / symbol / account universe has to come from
  // there rather than from the options book.
  const [botMeta, setBotMeta] = useState({ exchanges: [], symbolExchange: {}, accountExchange: {}, investments: [] });
  const [accountExchangeById, setAccountExchangeById] = useState({});
  const [optAccounts, setOptAccounts] = useState([]);   // options-side accounts
  const [cumBot,     setCumBot]     = useState(null);
  // Which coin's strategies are unfolded under it. One at a time: the point is
  // to read one coin's book, and several open at once buries the table.
  const [openToken,  setOpenToken]  = useState(null);
  // True when this page was opened from Options Summary, which is the only
  // time a Back control belongs on it.
  const [fromSummary, setFromSummary] = useState(false);
  const [loadingCum, setLoadingCum] = useState(false);
  // The filters the report on screen was actually run with — distinct from
  // the inputs above, which can be edited without pressing Load. Keeping them
  // apart is what lets the report re-run itself when the data changes: it
  // re-runs against what you loaded, not against a half-edited form.
  const [appliedCum, setAppliedCum] = useState(null);
  // Bumped whenever the underlying data changes, to re-run whatever is loaded.
  // The capital behind the book, as dated amounts. Loaded once and kept
  // here rather than recomputed per render: it changes when someone records
  // a change, not when the report is re-filtered.
  const [capital, setCapital] = useState([]);
  const [capErr, setCapErr] = useState(null);
  const [capBusy, setCapBusy] = useState(false);
  const [capForm, setCapForm] = useState({ effective_from: "", amount: "", note: "" });

  const [refreshTick, setRefreshTick] = useState(0);
  const [lastSynced, setLastSynced] = useState(null);
  // Set once the URL has been read, so the first render cannot overwrite the
  // address bar with defaults before the saved filters are restored.
  const [hydrated, setHydrated] = useState(false);

  const [accounts,        setAccounts]        = useState([]);

  // Loaded once on mount used to be the whole story, which is why an edit made
  // in another tab never reached this page: the report filtered a snapshot of
  // the trades taken when the page opened. It is now reloadable, and reloaded
  // whenever the data changes.
  const reloadTrades = useCallback(() => {
    return fetch("/api/options/trades?limit=9999", { cache: "no-store" })
      .then((r) => r.json())
      .then((j) => { if (j.error) throw new Error(j.error); setAllTrades(j.trades || []); })
      .catch((e) => setError(e.message))
      .finally(() => setLoadingList(false));
  }, []);

  useEffect(() => { reloadTrades(); }, [reloadTrades]);

  // Restore the tab and the loaded report from the address bar, so a browser
  // refresh — or a copied link — comes back to the same report rather than an
  // empty form.
  useEffect(() => {
    const sp = new URLSearchParams(window.location.search);
    // A strategy handed over from the summary, so the page opens on it.
    const wanted = sp.get("strategy");
    if (wanted) setSelectedId(wanted);
    if (sp.get("from_summary") === "1") setFromSummary(true);
    // Which coin was unfolded, so coming back lands where it left off.
    const open = sp.get("open");
    if (open) setOpenToken(open);
    const saved = {
      exchange: sp.get("ex")   || "all",
      symbol:   sp.get("sym")  || "all",
      account:  sp.get("acct") || "all",
      from:     sp.get("from") || "",
      to:       sp.get("to")   || "",
    };
    setCumExchange(saved.exchange);
    setCumSymbol(saved.symbol);
    setCumAccount(saved.account);
    setCumFrom(saved.from);
    setCumTo(saved.to);
    if (sp.get("r") === "1") setAppliedCum(saved);
    setHydrated(true);
  }, []);

  // Mirror the tab and the loaded report back into the address bar.
  // replaceState rather than router navigation: this is bookkeeping, not a
  // page change, and must not stack a history entry per filter.
  useEffect(() => {
    if (!hydrated) return;
    const sp = new URLSearchParams();
    if (openToken) sp.set("open", openToken);
    if (appliedCum) {
      sp.set("r", "1");
      if (appliedCum.exchange !== "all") sp.set("ex",   appliedCum.exchange);
      if (appliedCum.symbol   !== "all") sp.set("sym",  appliedCum.symbol);
      if (appliedCum.account  !== "all") sp.set("acct", appliedCum.account);
      if (appliedCum.from) sp.set("from", appliedCum.from);
      if (appliedCum.to)   sp.set("to",   appliedCum.to);
    }
    const qs = sp.toString();
    window.history.replaceState(null, "", qs ? `${window.location.pathname}?${qs}` : window.location.pathname);
  }, [hydrated, openToken, appliedCum]);

  // Any change to the data — from this tab, another tab, another device, or a
  // server-side worker — reloads the trades and re-runs the loaded report.
  useDataVersion(useCallback(() => {
    reloadTrades();
    setRefreshTick((t) => t + 1);
    setLastSynced(new Date());
  }, [reloadTrades]));

  useEffect(() => {
    fetch("/api/bot-period-summary")
      .then((r) => r.json())
      .then((j) => setAccounts(j.accounts || []))
      .catch(() => {});
  }, []);

  // id -> exchange for the options accounts. A linked account states its venue
  // outright, which is the only way symbols the grid bot never traded (CRWV,
  // INTC, BE...) can be placed at all — they have no bot_entries row to infer
  // from.
  useEffect(() => {
    fetch("/api/accounts")
      .then((r) => r.json())
      .then((j) => {
        const m = {};
        for (const a of j.accounts || []) m[a.id] = String(a.exchange || "").toUpperCase();
        setAccountExchangeById(m);
        setOptAccounts(j.accounts || []);
      })
      .catch(() => {});
  }, []);

  // limit=1 because only the metadata lists are wanted here; the endpoint
  // builds those from the whole table regardless of the row limit.
  useEffect(() => {
    fetch("/api/entries?limit=1", { cache: "no-store" })
      .then((r) => r.json())
      .then((j) => setBotMeta({
        exchanges: j.exchanges || [],
        symbolExchange: j.symbolExchange || {},
        accountExchange: j.accountExchange || {},
        investments: j.investments || [],
      }))
      .catch(() => {});
  }, []);


  // Base symbols only — ETH, BTC, SOL_USDC — with the two SOL spellings
  // already collapsed into one entry.
  const symbols = useMemo(() => {
    const s = new Set(allTrades.map((t) => canonToken(t.token)).filter(Boolean));
    return [...s].sort();
  }, [allTrades]);

  // Which exchange a base token belongs to, derived from the bot's own
  // symbols: BTC-PERPETUAL -> BTC -> DERIBIT, HYPE-USDC -> HYPE -> HYPERLIQUID.
  // Underscores are normalised first so the options book's SOL_USDC lands on
  // the same base as the bot's SOL-USDC-PERPETUAL.
  const tokenExchange = useMemo(() => {
    const m = {};
    Object.entries(botMeta.symbolExchange).forEach(([sym, ex]) => {
      m[baseToken(String(sym).split("_").join("-"))] = ex;
    });
    return m;
  }, [botMeta.symbolExchange]);

  const exchangeOf = (base) => tokenExchange[baseToken(String(base).split("_").join("-"))];

  // Venue of a whole trade row. The linked account is authoritative; the token
  // is consulted only for rows that predate account linking.
  const tradeExchange = (t) =>
    (t.account_id != null && accountExchangeById[t.account_id]) || exchangeOf(t.token);

  // The bot entry log's own investment figure is deliberately NOT read here
  // any more.
  //
  // It was the coin's standing allocation -- the whole book for that coin,
  // grid bot and options funded together -- and it took precedence over the
  // options table's own numbers. That made it answer a different question
  // than the column it appeared in: PLTR showed six strategies each
  // recording nothing and $17,700 underneath them, from an allocation last
  // touched months before any of those options existed. The Investment
  // column is now the options' own figure throughout, so every number in it
  // can be checked against the strategies that unfold out of it.
  //
  // The bot's PNL is still read, just below — that is a measurement over the
  // same window, not a standing fact, and the two were only ever confused
  // because they sat in neighbouring columns.

  // What the grid bot made on this coin, over the SAME window and filters as
  // the report. Unlike the investment — a standing allocation read from the
  // whole table — this is a result, so it has to honour the date range, which
  // is why it comes from the report response rather than the metadata.
  const botPnlOf = useMemo(() => {
    const rows = (cumBot?.symbolRows || []).map((r) => ({
      account: String(r.token_name || "").toUpperCase(),
      base: canonToken(String(r.token_symbol || "").split("_").join("-")),
      // A key for the caller, so a bot account matched by two options rows is
      // still only counted once in the total.
      key: `${r.token_name}||${r.token_symbol}`,
      net_pnl: Number(r.net_pnl || 0),
    }));
    return (base, account) => findBotRow(rows, base, account);
  }, [cumBot]);

  // A bot account name encodes BOTH a coin and an options account —
  // "SOL-HFT1" is SOL on HFT1, "SOL-HIDDEN" is SOL on HIDDEN-ROAD — because
  // the grid bot runs one coin per account while an options account holds
  // several. Matching on the account alone made SOL-HFT1 and SOL-HIDDEN
  // indistinguishable on the options side; matching on the coin alone made
  // both HIDDEN-ROAD coins collapse together.
  const optionsAccountFilter = (botAccount) => {
    if (!botAccount || botAccount === "all") return null;
    const exact = optAccounts.find((a) => a.name === botAccount);
    if (exact) return { id: String(exact.id), base: null };
    const dash = botAccount.indexOf("-");
    const coin = dash > 0 ? botAccount.slice(0, dash) : "";
    const hint = dash > 0 ? botAccount.slice(dash + 1) : botAccount;
    const match = optAccounts.find((a) => String(a.name).startsWith(hint));
    // No options counterpart: match nothing rather than everything, so the
    // figure cannot look as though the filter had been applied.
    return { id: match ? String(match.id) : null, base: coin ? canonToken(coin) : null };
  };

  // With no exchange chosen the list is unchanged. With one chosen it shows
  // only that exchange's symbols. Tokens the bot has never traded (equity
  // options with no bot_entries rows) have no exchange and drop out, which is
  // correct: this report is built on bot_entries.
  // Symbols actually held at the chosen venue. Derived from the trades rather
  // than from the token map alone, so equity symbols that only have a venue by
  // way of their account still appear.
  const cumSymbols = useMemo(() => {
    if (cumExchange === "all") return symbols;
    const here = new Set(
      allTrades.filter((t) => tradeExchange(t) === cumExchange).map((t) => canonToken(t.token))
    );
    return symbols.filter((sym) => here.has(sym));
  }, [symbols, cumExchange, tokenExchange, accountExchangeById, allTrades]);
  const cumAccounts = useMemo(
    () => (cumExchange === "all"
      ? accounts
      : accounts.filter((a) => botMeta.accountExchange[a.token_name] === cumExchange)),
    [accounts, cumExchange, botMeta.accountExchange]
  );

  const filteredTrades = useMemo(() => {
    return allTrades.filter((t) => {
      if (filterToken  !== "all" && baseToken(t.token) !== filterToken) return false;
      if (filterStatus !== "all" && t.status !== filterStatus) return false;
      const d = t.entry_date ? toLocalDateStr(t.entry_date) : null;
      const validDate = d && d !== "0000-00-00";
      if (filterDateFrom && validDate && d < filterDateFrom) return false;
      if (filterDateTo   && validDate && d > filterDateTo)   return false;
      return true;
    });
  }, [allTrades, filterToken, filterStatus, filterDateFrom, filterDateTo]);

  // One entry per STRATEGY. A combined structure is a single position spread
  // over several rows sharing a group_id, so listing its legs separately
  // offered the same strategy four times over.
  const strategyUnits = useMemo(() => {
    const byGroup = new Map();
    const units = [];
    filteredTrades.forEach((t) => {
      if (t.group_id) {
        if (byGroup.has(t.group_id)) { byGroup.get(t.group_id).legs.push(t); return; }
        const u = { key: `g:${t.group_id}`, id: String(t.id), group_id: t.group_id, legs: [t] };
        byGroup.set(t.group_id, u);
        units.push(u);
      } else {
        units.push({ key: `s:${t.id}`, id: String(t.id), group_id: null, legs: [t] });
      }
    });
    return units.map((u) => {
      const first = u.legs[0];
      const types = [...new Set(u.legs.map((l) => l.option_type).filter(Boolean))];
      return {
        ...u,
        token: baseToken(first.token),
        entry_date: first.entry_date,
        end_date: first.end_date,
        // Open if ANY leg is still open — the structure is not closed until
        // every leg is.
        status: u.legs.some((l) => l.status === "open") ? "OPEN" : "CLOSED",
        types,
      };
    });
  }, [filteredTrades]);

  // Legs of whatever is selected, so the panel can total the structure rather
  // than report whichever leg happened to be first.
  // Matched on the unit's own id first, then on any leg of it.
  //
  // A unit is identified by its first leg, and which leg that is depends on
  // the order the list happens to arrive in. A link from Options Summary
  // carries one leg's id, and if that is not the leg this page calls first,
  // the lookup found nothing and the panel fell back to showing that single
  // leg -- one column in the Option Details sheet instead of four, and a
  // booked PnL of whatever that leg alone carried, which for most structures
  // is 0 because the figure sits on a later leg.
  const selectedUnit = useMemo(() => {
    const id = String(selectedId);
    if (!id) return null;
    return strategyUnits.find((u) => u.id === id)
        || strategyUnits.find((u) => u.legs.some((l) => String(l.id) === id))
        || null;
  }, [strategyUnits, selectedId]);
  const unitLegs = selectedUnit ? selectedUnit.legs : (trade ? [trade] : []);

  // Drop a selection the filters have hidden -- but not before the list has
  // arrived. filteredTrades is empty on the first render, so a strategy named
  // in the url was being cleared a moment after it was read, before there was
  // anything to find it in.
  useEffect(() => {
    if (loadingList || !allTrades.length) return;
    if (selectedId && !filteredTrades.find((t) => String(t.id) === String(selectedId))) {
      setSelectedId("");
    }
  }, [loadingList, allTrades, filteredTrades, selectedId]);

  useEffect(() => {
    // The bot account follows the strategy -- see the effect below.
    if (!selectedId) { setTrade(null); setBotData(null); return; }
    setLoadingTrade(true);
    fetch(`/api/options/trades/${selectedId}`)
      .then((r) => r.json())
      .then((j) => { if (j.error) throw new Error(j.error); setTrade(j.trade); setBotData(null); })
      .catch((e) => setError(e.message))
      .finally(() => setLoadingTrade(false));
  }, [selectedId, refreshTick]);

  // The bot account that runs the selected strategy, picked for you.
  //
  // It used to be left to the user on the grounds that it was their choice of
  // comparison rather than a property of the strategy. In practice there is
  // only one right answer -- the bot running that coin on that account -- and
  // leaving it unset meant every strategy opened with no bot half at all and
  // a notice asking for an account to be chosen.
  //
  // Cleared, not left alone, when nothing matches: options HFT5 trades ETH and
  // SOL and the grid bot has no HFT5, so holding on to the previous choice
  // would have put another coin's bot figures beside this strategy.
  useEffect(() => {
    if (!trade || !accounts.length) return;
    const optAcct = optAccounts.find((a) => String(a.id) === String(trade.account_id))?.name;
    const resolved = botAccountFor(canonToken(trade.token), optAcct, accounts.map((a) => a.token_name));
    setSelectedAccount(resolved || "");
  }, [trade, accounts, optAccounts]);

  useEffect(() => {
    if (!trade || !selectedAccount) { setBotData(null); return; }
    const df = trade.entry_date ? toLocalDateStr(trade.entry_date) : null;
    const dt = trade.end_date   ? toLocalDateStr(trade.end_date)   : null;
    if (!df || !dt) { setBotData(null); return; }
    setLoadingBot(true);
    // The bot half must be the same coin as the strategy, not merely the same
    // account — see the note in the API route.
    const base = baseToken(String(trade.token || "").split("_").join("-")).toUpperCase();
    const p = new URLSearchParams({ date_from: df, date_to: dt, account: selectedAccount });
    if (base && base !== "—") p.set("token_base", base);
    fetch(`/api/bot-period-summary?${p}`)
      .then((r) => r.json())
      .then((j) => { if (j.error) throw new Error(j.error); setBotData(j); })
      .catch((e) => setError(e.message))
      .finally(() => setLoadingBot(false));
  }, [trade, selectedAccount]);

  // "Load Report" records the filters as applied; the effect below and the
  // options filter after it both read from that record. Clearing cumBot first
  // blanks the report on a deliberate load, so a new selection never shows the
  // previous one's numbers while it fetches.
  function loadCumulative() {
    setCumBot(null);
    setAppliedCum({
      from: cumFrom, to: cumTo, symbol: cumSymbol, account: cumAccount, exchange: cumExchange,
    });
  }

  // The bot half, fetched for the applied filters — and again on every data
  // The capital behind the book. Loaded once, and again whenever the data
  // version moves, so an amount recorded in another tab shows up here.
  useEffect(() => {
    let cancelled = false;
    fetch("/api/capital", { cache: "no-store" })
      .then((r) => r.json())
      .then((j) => { if (cancelled) return; if (j.error) throw new Error(j.error); setCapital(j.periods || []); })
      .catch((e) => { if (!cancelled) setCapErr(e.message); });
    return () => { cancelled = true; };
  }, [refreshTick]);

  /** Record an amount from a date, or revise the one already on that date. */
  const saveCapital = useCallback(async () => {
    setCapBusy(true); setCapErr(null);
    try {
      const res = await fetch("/api/capital", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify(capForm),
      });
      const j = await res.json();
      if (j.error) throw new Error(j.error);
      setCapital(j.periods || []);
      setCapForm({ effective_from: "", amount: "", note: "" });
    } catch (e) { setCapErr(e.message); }
    finally { setCapBusy(false); }
  }, [capForm]);

  const removeCapital = useCallback(async (p) => {
    // The period before it runs on through the days it covered, because ends
    // are derived rather than stored. Said plainly, since "delete" on a dated
    // row could as easily mean "leave a gap here".
    if (!window.confirm(
      `Remove the ${fmtCcy(p.amount)} recorded from ${fmt(p.from)}?\n\n`
      + `The amount before it carries on through those days instead.`)) return;
    setCapBusy(true); setCapErr(null);
    try {
      const res = await fetch(`/api/capital?id=${encodeURIComponent(p.id)}`, { method: "DELETE" });
      const j = await res.json();
      if (j.error) throw new Error(j.error);
      setCapital(j.periods || []);
    } catch (e) { setCapErr(e.message); }
    finally { setCapBusy(false); }
  }, []);

  // change. A background refresh deliberately does NOT clear cumBot first:
  // the report stays on screen and simply updates in place, instead of
  // flickering away every time another tab saves.
  useEffect(() => {
    if (!appliedCum) return;
    let cancelled = false;
    setLoadingCum(true);
    // Either bound may be omitted: no dates at all means the full history,
    // one date means open-ended on that side.
    const p = new URLSearchParams();
    if (appliedCum.from) p.set("date_from", appliedCum.from);
    if (appliedCum.to)   p.set("date_to",   appliedCum.to);
    if (appliedCum.account  !== "all") p.set("account",  appliedCum.account);
    if (appliedCum.symbol   !== "all") p.set("symbol",   botSymbolPrefix(appliedCum.symbol));
    if (appliedCum.exchange !== "all") p.set("exchange", appliedCum.exchange);
    fetch(`/api/cumulative-report?${p}`, { cache: "no-store" })
      .then((r) => r.json())
      .then((j) => { if (cancelled) return; if (j.error) throw new Error(j.error); setCumBot(j); })
      .catch((e) => { if (!cancelled) setError(e.message); })
      .finally(() => { if (!cancelled) setLoadingCum(false); });
    return () => { cancelled = true; };
  }, [appliedCum, refreshTick]);

  // The options half, derived rather than stored. It used to be a snapshot
  // taken when Load was pressed, so it could never reflect a later edit even
  // after the trades reloaded. Computed each render from the current trades it
  // updates the moment they do — and filtering a few hundred rows is free.
  const cumOpts = !appliedCum ? [] : (() => {
    const { from, to, symbol, account, exchange } = appliedCum;
    const acctFilter = optionsAccountFilter(account);
    return allTrades.filter((t) => {
      const d = t.entry_date ? toLocalDateStr(t.entry_date) : null;
      if (!d || d === "0000-00-00") return false;
      if (from && d < from) return false;
      if (to   && d > to)   return false;
      if (symbol !== "all" && canonToken(t.token) !== symbol) return false;
      // Keep the options half on the same exchange as the bot half, or
      // Combined PNL would add a Deribit-only bot total to an all-venue
      // options total.
      if (exchange !== "all" && tradeExchange(t) !== exchange) return false;
      // Account was previously applied only to the bot half, so SOL-HFT1 and
      // SOL-HIDDEN returned an identical options total.
      if (acctFilter) {
        if (!acctFilter.id) return false;
        if (String(t.account_id) !== acctFilter.id) return false;
        if (acctFilter.base && canonToken(t.token) !== acctFilter.base) return false;
      }
      return true;
    });
  })();

  /* Derived */
  const dateFrom = trade?.entry_date ? toLocalDateStr(trade.entry_date) : null;
  const dateTo   = trade?.end_date   ? toLocalDateStr(trade.end_date)   : null;

  // Fix: use local date (not toISOString) to avoid UTC timezone shift
  const runningDates = useMemo(() => {
    if (!dateFrom || !dateTo) return [];
    const dates = [];
    const start = new Date(dateFrom + "T00:00:00");
    const end   = new Date(dateTo   + "T00:00:00");
    for (let d = new Date(start); d <= end; d.setDate(d.getDate() + 1)) {
      dates.push(localIso(d));
    }
    return dates;
  }, [dateFrom, dateTo]);

  const numDays     = runningDates.length;
  // Sum across the structure's legs: a 4-leg condor's result is the sum of
  // its four, not the first one's.
  // Whether the bot actually traded this coin in this window. The option
  // result stands on its own without it.
  const hasBot = !!botData?.summary?.entry_count;

  const optionPnl   = unitLegs.length
    ? unitLegs.reduce((a, l) => a + optionPnlOf(l), 0)
    : (trade ? optionPnlOf(trade) : 0);
  const botNetPnl   = Number(botData?.summary?.net_pnl || 0);
  const combinedPnl = optionPnl + botNetPnl;
  const hasFilters  = filterToken !== "all" || filterStatus !== "all" || filterDateFrom || filterDateTo || selectedAccount;

  // Per-day map (date string → day row)
  // Jump from a strategy listed under a coin to its own analysis.
  //
  // The Strategy Analysis filters are widened first. Its list is filtered
  // independently of this report, so a strategy perfectly visible here can be
  // absent there -- and the selector would then have nothing to show for the
  // id just handed to it.
  //
  // The id is the one its own list would use: the first leg of the group in
  // allTrades order, not whichever leg this report happened to read first.
  const openStrategy = useCallback((gid, legId) => {
    const first = gid
      ? allTrades.find((t) => t.group_id != null && String(t.group_id) === String(gid))
      : allTrades.find((t) => String(t.id) === String(legId));
    const id = String(first?.id ?? legId);
    // A real navigation between two routes, so Back is the browser's own and
    // returns to the summary with its filters and unfolded coin restored from
    // the address bar -- no history entries forged by hand, no popstate
    // listener second-guessing them.
    router.push(`/options/analysis?strategy=${encodeURIComponent(id)}&from_summary=1`);
  }, [allTrades, router]);

  // Days this strategy's bot window shares with another strategy on the same
  // coin and account -- see lib/strategy-overlap.js for why this is flagged.
  //
  // Built from allTrades, not the filtered list: a neighbour hidden by the
  // page's own filters still shares the day.
  const overlaps = useMemo(() => {
    if (!trade || !dateFrom || !dateTo) return [];
    const today = toLocalDateStr(new Date());
    const windows = strategyWindows(allTrades, { canon: canonToken, toDate: toLocalDateStr, today });
    return overlappingWindows({
      selfKey:   selectedUnit?.group_id ? `g:${selectedUnit.group_id}` : `s:${trade.id}`,
      token:     canonToken(trade.token),
      accountId: trade.account_id,
      from: dateFrom, to: dateTo, windows,
    });
  }, [trade, dateFrom, dateTo, allTrades, selectedUnit]);

  const dayMap = useMemo(() => {
    const m = new Map();
    (botData?.dayBreakdown || []).forEach((d) => {
      const key = toLocalDateStr(d.date);
      if (key) m.set(key, d);
    });
    return m;
  }, [botData]);

  // Which of the shared days the bot actually traded, and what they are worth.
  const sharedDays = useMemo(() => sharedBotDays(
    overlaps,
    [...dayMap].map(([date, day]) => [date, Number(day?.net_pnl || 0)]),
  ), [overlaps, dayMap]);

  const sharedTotal = sharedDays.reduce((a, [, v]) => a + v, 0);

  return (
    <div className="min-h-screen bg-slate-50">
      <header className="border-b border-slate-200 bg-white px-6">
        <div className="flex h-16 items-center justify-between">
          <h1 className="text-lg font-bold text-slate-800">
            {view === "cumulative" ? "Options Summary" : "Strategy Analysis"}
          </h1>
          <Link href="/options" className="text-sm text-slate-500 hover:text-slate-700">← All Strategies</Link>
        </div>

      </header>

      <div className="p-4 sm:p-6 space-y-5">
        {error && (
          <div className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">{error}</div>
        )}

        {/* ── Strategy Analysis Tab ─────────────────────────── */}
        {activeTab === "analysis" && (<>

        {/* Only after a jump from the report: nothing to go back to
            otherwise. The browser's Back does the same thing. */}
        {fromSummary && (
          <button
            onClick={() => router.back()}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-semibold text-slate-600 hover:bg-slate-50 hover:text-slate-800 transition-colors">
            &larr; Back to Options Summary
          </button>
        )}

        {/* ── Strategy Selector ─────────────────────────────── */}
        <div className="rounded-xl border border-slate-100 bg-white p-5 shadow-card space-y-4">
          <div className="grid grid-cols-2 sm:grid-cols-5 gap-3">
            <div>
              <label className="mb-1 block text-xs font-semibold text-slate-500 uppercase tracking-wide">Symbol</label>
              <select value={filterToken} onChange={(e) => setFilterToken(e.target.value)}
                className="w-full rounded-lg border border-slate-200 px-3 py-2 text-sm focus:border-brand focus:outline-none">
                <option value="all">All Symbols</option>
                {symbols.map((s) => <option key={s} value={s}>{s}</option>)}
              </select>
            </div>
            <div>
              <label className="mb-1 block text-xs font-semibold text-slate-500 uppercase tracking-wide">Status</label>
              <select value={filterStatus} onChange={(e) => setFilterStatus(e.target.value)}
                className="w-full rounded-lg border border-slate-200 px-3 py-2 text-sm focus:border-brand focus:outline-none">
                <option value="all">All Status</option>
                <option value="open">Open</option>
                <option value="closed">Closed</option>
              </select>
            </div>
            <div>
              <label className="mb-1 block text-xs font-semibold text-slate-500 uppercase tracking-wide">Bot Account</label>
              <select value={selectedAccount} onChange={(e) => setSelectedAccount(e.target.value)}
                className="w-full rounded-lg border border-slate-200 px-3 py-2 text-sm focus:border-brand focus:outline-none">
                <option value="">All Accounts</option>
                {accounts.map((a) => <option key={a.token_name} value={a.token_name}>{a.token_name}</option>)}
              </select>
            </div>
            <div>
              <label className="mb-1 block text-xs font-semibold text-slate-500 uppercase tracking-wide">Entry Date From</label>
              <input type="date" value={filterDateFrom} onChange={(e) => setFilterDateFrom(e.target.value)}
                className="w-full rounded-lg border border-slate-200 px-3 py-2 text-sm focus:border-brand focus:outline-none" />
            </div>
            <div>
              <label className="mb-1 block text-xs font-semibold text-slate-500 uppercase tracking-wide">Entry Date To</label>
              <div className="flex gap-2">
                <input type="date" value={filterDateTo} onChange={(e) => setFilterDateTo(e.target.value)}
                  className="flex-1 rounded-lg border border-slate-200 px-3 py-2 text-sm focus:border-brand focus:outline-none" />
                {hasFilters && (
                  <button onClick={() => { setFilterToken("all"); setFilterStatus("all"); setFilterDateFrom(""); setFilterDateTo(""); setSelectedAccount(""); }}
                    className="rounded-lg border border-slate-200 px-3 py-2 text-xs font-medium text-slate-500 hover:bg-slate-50">
                    Clear
                  </button>
                )}
              </div>
            </div>
          </div>
          <div>
            <label className="mb-1.5 block text-sm font-semibold text-slate-700">
              Select Strategy
              {filteredTrades.length > 0 && <span className="ml-2 text-xs font-normal text-slate-400">({strategyUnits.length} found)</span>}
            </label>
            {loadingList ? (
              <p className="text-sm text-slate-400">Loading strategies…</p>
            ) : filteredTrades.length === 0 ? (
              <p className="text-sm text-amber-600">
                {allTrades.length === 0
                  ? <>No strategies yet — add one from the <Link href="/options" className="underline font-medium">dashboard</Link>.</>
                  : "No strategies match the selected filters."}
              </p>
            ) : (
              <StrategySelect
                units={strategyUnits}
                value={selectedId}
                onChange={setSelectedId}
                fmtDate={fmtDate}
              />
            )}
          </div>
        </div>

        {loadingTrade && <p className="text-sm text-slate-400">Loading strategy…</p>}

        {/* ── Analysis Body ─────────────────────────────────── */}
        {trade && (
          <div className="space-y-5">

            {/* Header 2-cards */}
            <div className="grid grid-cols-2 gap-4">
              <HeaderCard label="DATE" value={fmt(trade.entry_date)}><CalIcon /></HeaderCard>
              <HeaderCard label="TOKEN" value={baseToken(trade.token)} large>
                <TokenBadge token={baseToken(trade.token)} />
              </HeaderCard>
            </div>

            {/* Strategy dates */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              {/* Running days (with per-day metrics if bot loaded) */}
              <div className="rounded-xl border border-teal-100 bg-white p-5 shadow-card">
                <div className="flex items-center gap-2 mb-4">
                  <span className="h-8 w-8 rounded-lg bg-teal-50 flex items-center justify-center"><CalIcon sm /></span>
                  <h3 className="text-sm font-bold text-teal-700 uppercase tracking-wide">Strategy Running Days</h3>
                </div>
                {runningDates.length === 0 ? (
                  <p className="text-sm text-slate-400">Set entry date and end date to see running days.</p>
                ) : botData ? (
                  /* Table layout */
                  <div className="overflow-x-auto">
                    <table className="w-full text-sm border-collapse">
                      <thead>
                        <tr className="border-b border-slate-200">
                          <th className="py-2 pr-4 text-left text-xs font-semibold text-slate-400 uppercase tracking-wide whitespace-nowrap">Date</th>
                          <th className="py-2 px-3 text-right text-xs font-semibold text-slate-400 uppercase tracking-wide whitespace-nowrap">RTPS</th>
                          <th className="py-2 px-3 text-right text-xs font-semibold text-slate-400 uppercase tracking-wide whitespace-nowrap">Net PNL</th>
                          <th className="py-2 px-3 text-right text-xs font-semibold text-slate-400 uppercase tracking-wide whitespace-nowrap">Rebates</th>
                          <th className="py-2 px-3 text-right text-xs font-semibold text-slate-400 uppercase tracking-wide whitespace-nowrap">Flatten</th>
                          <th className="py-2 px-3 text-right text-xs font-semibold text-slate-400 uppercase tracking-wide whitespace-nowrap">Vol</th>
                          <th className="py-2 pl-3 text-right text-xs font-semibold text-slate-400 uppercase tracking-wide whitespace-nowrap">RTP PNL</th>
                        </tr>
                      </thead>
                      <tbody>
                        {runningDates.map((d) => {
                          const day = dayMap.get(d);
                          return (
                            <tr key={d} className="border-b border-dashed border-slate-100 last:border-0 hover:bg-slate-50/60">
                              <td className="py-2.5 pr-4 whitespace-nowrap">
                                <span className="text-sm font-bold text-teal-700">{fmt(d)}</span>
                              </td>
                              {day ? (
                                <>
                                  <td className="py-2.5 px-3 text-right text-sm font-semibold text-slate-700 whitespace-nowrap">{fmtNum(day.rtps)}</td>
                                  <td className={`py-2.5 px-3 text-right text-sm font-semibold whitespace-nowrap ${Number(day.net_pnl) >= 0 ? "text-emerald-600" : "text-red-500"}`}>{fmtCcy(day.net_pnl)}</td>
                                  <td className="py-2.5 px-3 text-right text-sm font-semibold text-slate-700 whitespace-nowrap">{fmtCcy(day.rebates)}</td>
                                  <td className={`py-2.5 px-3 text-right text-sm font-semibold whitespace-nowrap ${Number(day.flatten_pnl) >= 0 ? "text-emerald-600" : "text-red-500"}`}>{fmtCcy(day.flatten_pnl)}</td>
                                  <td className="py-2.5 px-3 text-right text-sm font-semibold text-slate-700 whitespace-nowrap">{fmtVol(day.volume)}</td>
                                  <td className="py-2.5 pl-3 text-right text-sm font-semibold text-slate-700 whitespace-nowrap">{fmtCcy(day.rtp_pnl)}</td>
                                </>
                              ) : (
                                <td colSpan={6} className="py-2.5 px-3 text-xs text-slate-400 italic">No bot data</td>
                              )}
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                ) : (
                  /* Simple chips before account selected */
                  <div className="flex flex-wrap gap-2">
                    {runningDates.map((d) => (
                      <span key={d} className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-1.5 text-sm font-medium text-slate-700">
                        {fmt(d)}
                      </span>
                    ))}
                  </div>
                )}
              </div>

              {/* Option entry / exit */}
              <div className="rounded-xl border border-teal-100 bg-white p-5 shadow-card space-y-5">
                <div className="flex items-center gap-3">
                  <span className="h-9 w-9 rounded-lg bg-teal-50 flex items-center justify-center shrink-0"><CalIcon sm /></span>
                  <div>
                    <p className="text-xs font-bold text-teal-600 uppercase tracking-wide">Option Entry Date</p>
                    <p className="text-xl font-bold text-slate-800">{fmt(trade.entry_date)}</p>
                  </div>
                </div>
                <div className="flex items-center gap-3">
                  <span className="h-9 w-9 rounded-lg bg-teal-50 flex items-center justify-center shrink-0"><CalIcon sm /></span>
                  <div>
                    <p className="text-xs font-bold text-teal-600 uppercase tracking-wide">Option Exit Date</p>
                    <p className="text-xl font-bold text-slate-800">{fmt(trade.end_date)}</p>
                  </div>
                </div>
              </div>
            </div>

            {/* The bot half is optional. Its absence is reported as a notice
                and never suppresses the option result, which is complete in
                its own right — the strategy made what it made whether or not a
                grid bot ran alongside it. */}
            {!selectedAccount ? (
              <div className="rounded-xl border border-teal-100 bg-teal-50 px-5 py-3 text-center text-sm text-teal-700 font-medium">
                Select a bot account above to add the bot half and see combined PNL.
              </div>
            ) : loadingBot ? (
              <div className="rounded-xl border border-slate-100 bg-white p-4 text-center text-sm text-slate-400">
                Loading bot metrics for <strong>{selectedAccount}</strong>…
              </div>
            ) : !hasBot ? (
              <div className="rounded-xl border border-amber-100 bg-amber-50 px-5 py-3 text-center text-sm text-amber-700">
                No bot entries for <strong>{baseToken(String(trade.token || "").split("_").join("-"))}</strong> on <strong>{selectedAccount}</strong> between {fmt(dateFrom)} and {fmt(dateTo)} — the grid bot did not trade this coin in that window, so Combined PNL is the option result alone.
              </div>
            ) : null}

              <>
                {/* Bot metrics row */}
                {hasBot && (
                <div className="rounded-xl border border-slate-100 bg-white p-5 shadow-card">
                  <p className="text-xs font-semibold text-slate-400 uppercase tracking-wide mb-4">
                    Bot Metrics — {baseToken(String(trade.token || "").split("_").join("-"))} on {selectedAccount} · {fmt(dateFrom)} → {fmt(dateTo)}
                  </p>
                  {/* Shared days are stated rather than left to be discovered by
                      adding the per-strategy figures up and finding they exceed
                      the token total. */}
                  {sharedDays.length > 0 && (
                    <div className="mb-4 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-xs text-amber-800">
                      <span className="font-semibold">
                        {sharedDays.length === 1 ? "1 bot day is shared" : `${sharedDays.length} bot days are shared`}
                        {" "}with {overlaps.length === 1 ? "another" : `${overlaps.length} other`} {baseToken(String(trade.token || "").split("_").join("-"))} strateg{overlaps.length === 1 ? "y" : "ies"}.
                      </span>{" "}
                      {sharedDays.map(([d, v], i) => (
                        <span key={d}>{i > 0 ? ", " : ""}{fmt(d)} ({fmtCcy(v)})</span>
                      ))}
                      {sharedDays.length > 1 && <> — {fmtCcy(sharedTotal)} in total</>}.
                      {" "}These figures count {sharedDays.length === 1 ? "that day" : "those days"} in full, which is right for this
                      strategy. Adding this strategy&apos;s bot PNL to its neighbour&apos;s would count
                      {" "}{sharedDays.length === 1 ? "it" : "them"} twice — the Cumulative Report counts each day once.
                    </div>
                  )}
                  <div className="grid grid-cols-4 sm:grid-cols-7 gap-3">
                    <BotBox label="RTPS"          sub="Per-RTP"    value={fmtNum(botData.summary.rtps)} />
                    <BotBox label="Per Hour RTPS" sub="Avg/Hr"     value={fmtNum(botData.summary.per_hour_rtps)} />
                    <BotBox label="Rebates"       sub="Total"      value={fmtCcy(botData.summary.rebates)} />
                    <BotBox label="Flatten PNL"   sub="Total"      value={fmtCcy(botData.summary.flatten_pnl)} signed />
                    <BotBox label="Net PNL"       sub="Total"      value={fmtCcy(botData.summary.net_pnl)} signed />
                    <BotBox label="Volume"        sub="Total"      value={fmtVol(botData.summary.volume)} />
                    <BotBox label="APY"           sub="Annualised" value={botData.summary.apy != null ? `${Number(botData.summary.apy).toFixed(2)}%` : "—"} />
                  </div>
                </div>
                )}

                {/* Highlight cards */}
                <div className={`grid grid-cols-1 gap-4 ${hasBot ? "sm:grid-cols-2" : ""}`}>
                  <div className="rounded-xl border border-teal-200 bg-white p-5 shadow-card flex items-center gap-4">
                    <div className="h-14 w-14 rounded-xl bg-teal-50 flex items-center justify-center shrink-0">
                      <svg className="h-7 w-7 text-teal-600" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                        <path d="M21 12V7H5a2 2 0 010-4h14v4" strokeLinecap="round"/>
                        <path d="M3 5v14a2 2 0 002 2h16v-5" strokeLinecap="round"/>
                        <path d="M18 12a2 2 0 000 4h4v-4z"/>
                      </svg>
                    </div>
                    <div>
                      <p className="text-xs font-bold text-teal-600 uppercase tracking-wide">Option Booked PNL</p>
                      <p className="text-xs text-slate-400 mt-0.5">OPTION · BOOKED PNL</p>
                      <p className={`text-2xl font-extrabold mt-1 ${optionPnl >= 0 ? "text-emerald-600" : "text-red-600"}`}>{fmtCcy(optionPnl)}</p>
                    </div>
                  </div>
                  {hasBot && (
                  <div className="rounded-xl border border-indigo-200 bg-white p-5 shadow-card flex items-center gap-4">
                    <div className="h-14 w-14 rounded-xl bg-indigo-50 flex items-center justify-center shrink-0">
                      <svg className="h-7 w-7 text-indigo-600" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                        <rect x="2" y="3" width="20" height="14" rx="2"/>
                        <path d="M8 21h8M12 17v4" strokeLinecap="round"/>
                        <path d="M7 8l3 3 2-2 3 3" strokeLinecap="round" strokeLinejoin="round"/>
                      </svg>
                    </div>
                    <div>
                      <p className="text-xs font-bold text-indigo-600 uppercase tracking-wide">RTPS ({numDays} Day Bot)</p>
                      <p className="text-xs text-slate-400 mt-0.5">{numDays} DAY BOT · NET PNL</p>
                      <p className="text-base font-semibold text-slate-700 mt-1">RTPS: {fmtNum(botData.summary.rtps)}</p>
                      <p className={`text-base font-bold ${botNetPnl >= 0 ? "text-emerald-600" : "text-red-600"}`}>Net PNL: {fmtCcy(botNetPnl)}</p>
                    </div>
                  </div>
                  )}
                </div>

                {/* Combined PNL */}
                <div className="rounded-xl border-2 border-teal-200 bg-white py-6 px-8 shadow-card">
                  <div className="flex items-center gap-4">
                    <div className="h-px flex-1 bg-teal-100" />
                    <div className="text-center">
                      <svg className="h-9 w-9 text-teal-600 mx-auto mb-2" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                        <path d="M3 3v18h18" strokeLinecap="round"/>
                        <path d="M7 16l4-4 4 4 4-6" strokeLinecap="round" strokeLinejoin="round"/>
                      </svg>
                      <p className="text-sm font-bold text-teal-700 uppercase tracking-widest">Combined Net PNL</p>
                      <p className={`text-4xl font-extrabold mt-1 ${combinedPnl >= 0 ? "text-emerald-600" : "text-red-600"}`}>
                        {fmtCcy(combinedPnl)}
                      </p>
                      <p className="text-xs text-slate-400 mt-2">
                        {hasBot
                          ? `Option ${fmtCcy(optionPnl)} + Bot ${fmtCcy(botNetPnl)}`
                          : `Option ${fmtCcy(optionPnl)} · no bot activity for this coin in the window`}
                      </p>
                    </div>
                    <div className="h-px flex-1 bg-teal-100" />
                  </div>
                </div>

                {/* Details columns */}
                <div className={`grid grid-cols-1 gap-4 ${hasBot ? "sm:grid-cols-2" : ""}`}>
                  {/* Option Details — full input */}
                  <div className="rounded-xl border border-teal-100 bg-white p-5 shadow-card">
                    <SecHead color="teal" title="Option Details" icon="doc" />
                    <div className="mt-4">
                      {unitLegs.length > 1 ? (
                        /* One column per leg, so a combined structure reads as
                           the single position it is rather than as whichever
                           leg happened to be selected. */
                        <div className="overflow-x-auto">
                          <table className="w-full text-sm border-collapse">
                            <thead>
                              <tr className="border-b border-slate-200">
                                <th className="py-2 pr-3 text-left text-xs font-semibold text-slate-400 uppercase tracking-wide">Field</th>
                                {unitLegs.map((l) => (
                                  <th key={l.id} className="py-2 px-2 text-right text-xs font-semibold text-slate-400 uppercase tracking-wide whitespace-nowrap">
                                    {legTypeLabel(l)} {l.options_strike}
                                  </th>
                                ))}
                              </tr>
                            </thead>
                            <tbody>
                              {OPT_FIELDS.map(({ key, label, fmt: f }) => (
                                <tr key={key} className="border-b border-dashed border-slate-100 last:border-0">
                                  <td className="py-2 pr-3 text-xs text-slate-500 whitespace-nowrap">{label}</td>
                                  {unitLegs.map((l) => {
                                    const raw = l[key];
                                    let val;
                                    // Direction belongs beside the type, not
                                    // left to be read off the sign of a
                                    // quantity further down the column.
                                    if (key === "option_type") val = legTypeLabel(l);
                                    else if (f === "date") val = fmt(raw);
                                    else if (f === "currency") val = fmtCcy(raw);
                                    else if (f === "number") val = fmtNum(raw, 4);
                                    else val = raw != null && raw !== "" ? String(raw) : "—";
                                    const colored = f === "currency" && (key === "net_booked_pnl" || key === "market_making_pl");
                                    const neg = colored && Number(raw) < 0;
                                    return (
                                      <td key={l.id} className={`py-2 px-2 text-right text-sm font-semibold whitespace-nowrap ${colored ? (neg ? "text-red-500" : "text-emerald-600") : "text-slate-700"}`}>
                                        {val}
                                      </td>
                                    );
                                  })}
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      ) : (
                        OPT_FIELDS.map(({ key, label, fmt: f }) => {
                          const raw = trade[key];
                          let val;
                          if (key === "option_type") val = legTypeLabel(trade);
                          else if (f === "date") val = fmt(raw);
                          else if (f === "currency") val = fmtCcy(raw);
                          else if (f === "number") val = fmtNum(raw, 4);
                          else val = raw != null && raw !== "" ? String(raw) : "—";
                          const colored = f === "currency" && (key === "net_booked_pnl" || key === "market_making_pl");
                          return <DRow key={key} label={label} value={val} colored={colored} />;
                        })
                      )}
                    </div>
                  </div>

                  {/* The bot's configuration sheet */}
                  <div className="space-y-4">
                    {hasBot && botData.latestEntry && (
                      <div className="rounded-xl border border-indigo-100 bg-white p-5 shadow-card">
                        <SecHead color="indigo" title="Bot Sheet Details" icon="bot" />
                        <p className="mt-1 text-xs text-slate-400">
                          Settings as of {fmt(botData.latestEntry.entry_datetime)}
                        </p>
                        <div className="mt-4">
                          {BOT_PARAM_FIELDS.map(({ key, label, fmt: f }) => {
                            const raw = botData.latestEntry[key];
                            if (raw === null || raw === undefined || raw === "") return null;
                            return <DRow key={key} label={label} value={fmtVal(raw, f)} />;
                          })}
                        </div>
                      </div>
                    )}
                  </div>
                </div>
              </>
          </div>
        )}

        </>)}

        {/* ── Cumulative Report Tab ─────────────────────────── */}
        {activeTab === "cumulative" && (
        <div className="space-y-5">
            {/* Filters + date range */}
            <div className="rounded-xl border border-slate-100 bg-white p-5 shadow-card">
              <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
                <h2 className="text-sm font-bold text-slate-700">Select Date Range &amp; Filters</h2>
                {/* Says the report is live, so nobody has to wonder whether an
                    edit made in another tab has been picked up. */}
                {appliedCum && (
                  <span className="inline-flex items-center gap-1.5 text-xs text-slate-400">
                    <span className={`h-1.5 w-1.5 rounded-full ${loadingCum ? "bg-amber-400 animate-pulse" : "bg-emerald-500"}`} />
                    {loadingCum
                      ? "Updating…"
                      : lastSynced
                        ? `Auto-updates when data changes · refreshed ${lastSynced.toLocaleTimeString()}`
                        : "Auto-updates when data changes"}
                  </span>
                )}
              </div>
              <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3 items-end">
                <div>
                  <label className="mb-1 block text-xs font-semibold text-slate-500 uppercase tracking-wide">Exchange</label>
                  <select value={cumExchange}
                    onChange={(e) => {
                      const next = e.target.value;
                      setCumExchange(next);
                      // Drop a symbol or account belonging to another exchange,
                      // otherwise the filters contradict and the report returns
                      // empty with nothing on screen to explain why.
                      if (next !== "all") {
                        if (cumSymbol !== "all" && exchangeOf(cumSymbol) !== next) setCumSymbol("all");
                        if (cumAccount !== "all" && botMeta.accountExchange[cumAccount] !== next) setCumAccount("all");
                      }
                    }}
                    className="w-full rounded-lg border border-slate-200 px-3 py-2 text-sm focus:border-brand focus:outline-none">
                    <option value="all">All Exchanges</option>
                    {botMeta.exchanges.map((x) => <option key={x} value={x}>{x}</option>)}
                  </select>
                </div>
                <div>
                  <label className="mb-1 block text-xs font-semibold text-slate-500 uppercase tracking-wide">Symbol</label>
                  <select value={cumSymbol} onChange={(e) => setCumSymbol(e.target.value)}
                    className="w-full rounded-lg border border-slate-200 px-3 py-2 text-sm focus:border-brand focus:outline-none">
                    <option value="all">All Symbols</option>
                    {cumSymbols.map((s) => <option key={s} value={s}>{s}</option>)}
                  </select>
                </div>
                <div>
                  <label className="mb-1 block text-xs font-semibold text-slate-500 uppercase tracking-wide">Account</label>
                  <select value={cumAccount} onChange={(e) => setCumAccount(e.target.value)}
                    className="w-full rounded-lg border border-slate-200 px-3 py-2 text-sm focus:border-brand focus:outline-none">
                    <option value="all">All Accounts</option>
                    {cumAccounts.map((a) => <option key={a.token_name} value={a.token_name}>{a.token_name}</option>)}
                  </select>
                </div>
                <div>
                  <label className="mb-1 block text-xs font-semibold text-slate-500 uppercase tracking-wide">From</label>
                  <input type="date" value={cumFrom} onChange={(e) => setCumFrom(e.target.value)}
                    className="w-full rounded-lg border border-slate-200 px-3 py-2 text-sm focus:border-brand focus:outline-none" />
                </div>
                <div>
                  <label className="mb-1 block text-xs font-semibold text-slate-500 uppercase tracking-wide">To</label>
                  <input type="date" value={cumTo} onChange={(e) => setCumTo(e.target.value)}
                    className="w-full rounded-lg border border-slate-200 px-3 py-2 text-sm focus:border-brand focus:outline-none" />
                </div>
                <div className="flex items-end">
                  <button onClick={loadCumulative} disabled={loadingCum}
                    className="w-full rounded-lg bg-teal-600 px-5 py-2 text-sm font-semibold text-white hover:bg-teal-700 disabled:opacity-50">
                    {loadingCum ? "Loading…" : (cumFrom || cumTo) ? "Load Report" : "Load All Data"}
                  </button>
                </div>
              </div>
            </div>

            {/* Results */}
            {cumBot && (() => {
              // Aggregate options PNL by base token.
              //
              // A combined structure is ONE strategy spread over several rows
              // that share a group_id — a 4-leg iron condor is one position,
              // not four. Counting rows made a token look four times as busy
              // as it was. P&L still sums across every leg, because the
              // structure's result is the sum of its legs; only the count and
              // the investment collapse to the group.
              // Keyed on token AND account. One coin can run on several
              // accounts at different sizes — SOL_USDC is $40,000 on HFT1 and
              // $17,000 on HIDDEN-ROAD — and folding them together averaged
              // the two into a $28,500 figure that describes neither.
              // Verified safe: no combined group spans more than one account
              // or token, so the pair identifies a strategy unambiguously.
              const acctNameById = {};
              optAccounts.forEach((a) => { acctNameById[a.id] = a.name || String(a.id); });

              const todayIdx = dayIndex(localIso(new Date()));

              const optByToken = {};
              const seenGroups = new Set();
              cumOpts.forEach((t) => {
                const sym = canonToken(t.token);
                const acct = t.account_id != null ? (acctNameById[t.account_id] || String(t.account_id)) : "—";
                const key = `${sym}||${acct}`;
                if (!optByToken[key]) {
                  optByToken[key] = { token: sym, account: acct, key, pnl: 0, strategies: 0, invSum: 0, invCount: 0, spans: [], byStrategy: new Map() };
                }
                const b = optByToken[key];
                b.pnl += optionPnlOf(t);

                // A row with no group_id is a standalone one-leg strategy and
                // always counts. A grouped row counts only the first time its
                // group is seen.
                const gid = t.group_id == null ? null : String(t.group_id);
                const isNewStrategy = gid === null || !seenGroups.has(gid);
                if (gid !== null) seenGroups.add(gid);

                // The same legs again, kept per strategy rather than summed
                // into the coin, so the row can be unfolded into the
                // strategies behind it.
                const sKey = gid === null ? `s:${t.id}` : `g:${gid}`;
                let st = b.byStrategy.get(sKey);
                if (!st) {
                  st = { key: sKey, gid, legId: t.id, legs: 0, fut: 0, opt: 0, net: 0,
                         entry: toLocalDateStr(t.entry_date), end: toLocalDateStr(t.end_date),
                         open: false, types: new Set(), investment: null };
                  b.byStrategy.set(sKey, st);
                }
                st.legs += 1;
                st.fut += Number(t.fut_pnl || 0);
                st.opt += Number(t.opt_pnl || 0);
                st.net += optionPnlOf(t);
                if (t.option_type) st.types.add(String(t.option_type).toUpperCase());
                // Open while ANY leg is: a structure is not closed until every
                // leg is.
                if (t.status === "open") st.open = true;
                if (st.investment == null && Number(t.investment) > 0) st.investment = Number(t.investment);
                const legEnd = toLocalDateStr(t.end_date);
                if (legEnd && (!st.end || legEnd > st.end)) st.end = legEnd;
                const legEntry = toLocalDateStr(t.entry_date);
                if (legEntry && (!st.entry || legEntry < st.entry)) st.entry = legEntry;
                if (isNewStrategy) {
                  b.strategies += 1;
                  // The capital behind each strategy is gathered from
                  // st.investment once every leg has been seen — see below.
                  // It used to be sampled HERE, from whichever leg happened
                  // to be the first of its group, on the reasoning that every
                  // leg carries the same figure. Every leg that HAS one does;
                  // not every leg has one. A four-legged BE structure records
                  // 14,500 on its middle two legs and nothing on the outer
                  // two, so the first leg read null and the coin's investment
                  // silently lost it -- while the per-strategy column, which
                  // takes the first leg that has a value, showed it. The two
                  // disagreed about the same structure.
                  // How long the strategy was live. An open one is still
                  // running, so it counts up to today rather than stopping at
                  // whatever its last recorded date happens to be.
                  const from = toLocalDateStr(t.entry_date);
                  if (from) b.spans.push([from, toLocalDateStr(t.end_date)]);
                }
              });

              // The union of every day this row's capital was deployed, and the
              // union across the whole table for the total line.
              const allSpans = [];
              Object.values(optByToken).forEach((b) => {
                b.days = activeDays(b.spans, todayIdx).size;
                allSpans.push(...b.spans);

                // Investment comes from the bot's entry log, where it stands for
                // the coin's whole book — bot and options together. Coins the
                // grid bot never traded have no such row, and those fall back to
                // the options table's own figure, averaged across the token's
                // strategies rather than summed: the same balance is redeployed
                // trade after trade, so adding it up would report it many times
                // over.
                // Gathered from the strategies themselves, so this and the
                // column that unfolds beneath it are reading one number.
                const recorded = [...b.byStrategy.values()]
                  .map((st) => st.investment)
                  .filter((v) => Number.isFinite(v) && v > 0);
                b.invCount = recorded.length;
                b.invSum = recorded.reduce((a, v) => a + v, 0);

                // The average of the strategies, and nothing else.
                //
                // The bot entry log used to win here, as the coin's standing
                // allocation -- the whole book for that coin, bot and options
                // together. It is a real number and it was answering a
                // different question than the one this column asks, which is
                // what made PLTR unreadable: six strategies each recording
                // nothing, and $17,700 underneath them from a grid-bot
                // allocation last touched months before any of those options
                // existed. Every figure in this column now comes from the
                // strategies that unfold out of it, so it can be checked by
                // looking.
                //
                // Averaged, not summed: the same balance is redeployed
                // strategy after strategy, so adding it up would report the
                // money as many times as it was used.
                //
                // A coin whose strategies record nothing has no average and
                // shows a dash. Its APY goes with it, which is right -- there
                // is no return to state on capital that was never entered.
                b.investment = b.invCount ? b.invSum / b.invCount : null;

                b.invRecorded = b.invCount;
                b.apy = apyOf(b.pnl, b.investment, b.days);

                // What the bot made on the same coin over the same window.
                const botRow = botPnlOf(b.token, b.account);
                b.botPnl = botRow ? botRow.net_pnl : null;
                b.botKey = botRow ? botRow.key : null;
              });

              const totalOptPnl = Object.values(optByToken).reduce((a, b) => a + b.pnl, 0);
              const totalStrategies = Object.values(optByToken).reduce((a, b) => a + b.strategies, 0);
              // Each row is a distinct coin-and-account book, so the capital
              // behind them adds up — unlike the days, which overlap and are
              // unioned the same way a single row's are.
              const totalInvestment = Object.values(optByToken)
                .reduce((a, b) => a + (b.investment || 0), 0);
              const totalDays = activeDays(allSpans, todayIdx).size;
              const totalApy = apyOf(totalOptPnl, totalInvestment, totalDays);

              // How hard the capital worked: what every strategy put to work,
              // against what there was to put to work.
              //
              // SUMMED here, where the column above averages, and the two are
              // not in conflict. The column answers "how much stood behind a
              // typical strategy on this coin", which is an average; this
              // answers "how much went out of the door altogether", which is
              // a total. Averaging here would report a fraction of a turn
              // however busy the book had been.
              //
              // One entry per STRATEGY, from byStrategy, so a four-legged
              // structure that records its figure on several legs is counted
              // once. These rows are already filtered by the date range on
              // screen -- they come from cumOpts -- so the rotation follows
              // the filters without being told about them.
              const capitalEntries = Object.values(optByToken).flatMap((b) =>
                [...b.byStrategy.values()]
                  .filter((st) => Number.isFinite(st.investment) && st.investment > 0)
                  .map((st) => ({ amount: st.investment, day: st.entry })));

              const rot = rotation(capitalEntries, capital,
                { from: appliedCum?.from, to: appliedCum?.to });
              const capNow = capitalForRange(capital,
                { from: appliedCum?.from, to: appliedCum?.to });
              // Each bot account-and-symbol counts once, however many options
              // rows resolved onto it.
              const seenBotKeys = new Set();
              const totalBotPnl = Object.values(optByToken).reduce((a, b) => {
                if (b.botKey == null || seenBotKeys.has(b.botKey)) return a;
                seenBotKeys.add(b.botKey);
                return a + b.botPnl;
              }, 0);

              return (
                <>
                  {/* Summary banner */}
                  {/* Bot RTP PNL is gone: Bot Net PNL already reports the bot
                      half, and RTP is one component of it, so the pair read as
                      two separate results. The per-account table below still
                      breaks out RTP PNL for anyone who wants the split. */}
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                    <SummaryCard label="Bot Net PNL" value={fmtCcy(cumBot.totals.net_pnl)} colored />
                    <SummaryCard label="Options PNL" value={fmtCcy(totalOptPnl)} colored />
                    <SummaryCard label="Combined PNL" value={fmtCcy(cumBot.totals.net_pnl + totalOptPnl)} colored big />
                  </div>

                  {/* The capital, and how many times it was turned over. */}
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                    <SummaryCard
                      label="Total Investment"
                      value={capNow.amount != null ? fmtCcy(capNow.amount) : "—"}
                      sub={capNow.amount == null
                        ? "none recorded — add one below"
                        : capNow.spans > 1
                          ? `${fmt(capNow.from)} onward · ${capNow.spans} amounts in this range`
                          : `from ${fmt(capNow.from)}`} />
                    <SummaryCard
                      label="Capital Rotation"
                      value={rot.turns != null ? `${rot.turns.toFixed(2)}×` : "—"}
                      sub={rot.turns == null
                        ? (capital.length ? "nothing deployed in this range" : "record the capital below")
                        : `${fmtCcy(rot.attributed)} deployed over ${rot.attributedCount} strateg${rot.attributedCount === 1 ? "y" : "ies"}`}
                      big />
                  </div>

                  {/* The working, when the range crossed a change. One number
                      cannot describe two capital bases, and this is the only
                      place the arithmetic can be checked. */}
                  {rot.parts.length > 1 && (
                    <div className="rounded-xl border border-slate-100 bg-slate-50 px-4 py-3">
                      <p className="mb-2 text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                        Rotation by capital period
                      </p>
                      <div className="space-y-1">
                        {rot.parts.map((p) => (
                          <p key={p.from} className="flex flex-wrap items-baseline justify-between gap-x-3 text-xs text-slate-600">
                            <span className="tabular-nums">
                              {fmt(p.from)} → {p.to ? fmt(p.to) : "now"}
                              <span className="ml-2 text-slate-400">capital {fmtCcy(p.capital)}</span>
                            </span>
                            <span className="tabular-nums">
                              {fmtCcy(p.deployed)} deployed
                              <strong className="ml-2 text-slate-700">{p.turns.toFixed(2)}×</strong>
                            </span>
                          </p>
                        ))}
                        <p className="flex items-baseline justify-between gap-x-3 border-t border-slate-200 pt-1 text-xs font-semibold text-slate-700">
                          <span>added</span>
                          <span className="tabular-nums">{rot.turns.toFixed(2)}×</span>
                        </p>
                      </div>
                    </div>
                  )}

                  {/* Money put to work before any capital was recorded cannot
                      be divided by anything, so it is named rather than
                      folded into the first period -- which would show capital
                      turning over before it existed. */}
                  {rot.unattributedCount > 0 && (
                    <div className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-xs text-amber-800">
                      {fmtCcy(rot.unattributed)} across {rot.unattributedCount} strateg{rot.unattributedCount === 1 ? "y" : "ies"}
                      {" "}was deployed before the earliest capital entry, so it is not counted in the rotation.
                      {capital.length > 0 && <> Record an amount from {fmt(capital[0].from)} or earlier to include it.</>}
                    </div>
                  )}

                  <CapitalPanel
                    periods={capital} form={capForm} setForm={setCapForm}
                    onSave={saveCapital} onRemove={removeCapital}
                    busy={capBusy} error={capErr} />

                  {/* Per-account bot table */}
                  <div className="rounded-xl border border-slate-100 bg-white p-5 shadow-card">
                    <h3 className="text-sm font-bold text-slate-700 mb-4">
                      Bot Performance by Account
                      <span className="ml-2 text-xs font-normal text-slate-400">{fmt(cumFrom)} → {fmt(cumTo)}</span>
                    </h3>
                    <div className="overflow-x-auto">
                      <table className="w-full text-sm border-collapse">
                        <thead>
                          <tr className="border-b border-slate-200">
                            {["Account","Symbol","RTPS","Net PNL","RTP PNL","Rebates","Flatten","Hedge Recovery PNL","Volume","Days"].map((h) => (
                              <th key={h} className={`py-2 px-3 text-xs font-semibold text-slate-400 uppercase tracking-wide whitespace-nowrap ${h === "Account" || h === "Symbol" ? "text-left" : "text-right"}`}>{h}</th>
                            ))}
                          </tr>
                        </thead>
                        <tbody>
                          {cumBot.rows.map((r) => (
                            <tr key={r.token_name} className="border-b border-dashed border-slate-100 last:border-0 hover:bg-slate-50/60">
                              <td className="py-2.5 px-3 text-sm font-semibold text-teal-700 whitespace-nowrap">{r.token_name}</td>
                              <td className="py-2.5 px-3 text-sm text-slate-600 whitespace-nowrap">{r.token_symbol}</td>
                              <td className="py-2.5 px-3 text-right text-sm font-semibold text-slate-700 whitespace-nowrap">{fmtNum(r.rtps)}</td>
                              <td className={`py-2.5 px-3 text-right text-sm font-bold whitespace-nowrap ${Number(r.net_pnl) >= 0 ? "text-emerald-600" : "text-red-500"}`}>{fmtCcy(r.net_pnl)}</td>
                              <td className="py-2.5 px-3 text-right text-sm font-semibold text-slate-700 whitespace-nowrap">{fmtCcy(r.rtp_pnl)}</td>
                              <td className="py-2.5 px-3 text-right text-sm font-semibold text-slate-700 whitespace-nowrap">{fmtCcy(r.rebates)}</td>
                              <td className={`py-2.5 px-3 text-right text-sm font-semibold whitespace-nowrap ${Number(r.flatten_pnl) >= 0 ? "text-emerald-600" : "text-red-500"}`}>{fmtCcy(r.flatten_pnl)}</td>
                              <td className="py-2.5 px-3 text-right text-sm font-semibold text-indigo-600 whitespace-nowrap">{fmtCcy(r.gamma_booked)}</td>
                              <td className="py-2.5 px-3 text-right text-sm font-semibold text-slate-700 whitespace-nowrap">{fmtVol(r.volume)}</td>
                              <td className="py-2.5 px-3 text-right text-sm text-slate-500 whitespace-nowrap">{r.active_days}</td>
                            </tr>
                          ))}
                          {/* Totals row */}
                          <tr className="border-t-2 border-slate-200 bg-slate-50 font-bold">
                            <td className="py-2.5 px-3 text-sm text-slate-700" colSpan={2}>TOTAL</td>
                            <td className="py-2.5 px-3 text-right text-sm text-slate-500">—</td>
                            <td className={`py-2.5 px-3 text-right text-sm font-bold ${cumBot.totals.net_pnl >= 0 ? "text-emerald-600" : "text-red-500"}`}>{fmtCcy(cumBot.totals.net_pnl)}</td>
                            <td className="py-2.5 px-3 text-right text-sm text-slate-700">{fmtCcy(cumBot.totals.rtp_pnl)}</td>
                            <td className="py-2.5 px-3 text-right text-sm text-slate-700">{fmtCcy(cumBot.totals.rebates)}</td>
                            <td className={`py-2.5 px-3 text-right text-sm font-bold ${cumBot.totals.flatten_pnl >= 0 ? "text-emerald-600" : "text-red-500"}`}>{fmtCcy(cumBot.totals.flatten_pnl)}</td>
                            <td className="py-2.5 px-3 text-right text-sm font-bold text-indigo-600">{fmtCcy(cumBot.totals.gamma_booked)}</td>
                            <td className="py-2.5 px-3 text-right text-sm text-slate-700">{fmtVol(cumBot.totals.volume)}</td>
                            <td className="py-2.5 px-3 text-right text-sm text-slate-500">—</td>
                          </tr>
                        </tbody>
                      </table>
                    </div>
                  </div>

                  {/* Options PNL by token */}
                  {cumOpts.length > 0 && (
                    <div className="rounded-xl border border-teal-100 bg-white p-5 shadow-card">
                      <h3 className="text-sm font-bold text-slate-700 mb-4">
                        Options PNL by Token
                        <span className="ml-2 text-xs font-normal text-slate-400">
                          {totalStrategies} strateg{totalStrategies === 1 ? "y" : "ies"}
                          <span className="ml-1">({cumOpts.length} legs)</span>
                        </span>
                      </h3>
                      <div className="overflow-x-auto">
                        <table className="w-full text-sm border-collapse">
                          <thead>
                            <tr className="border-b border-slate-200">
                              {["Token","Account","Strategies","Days","Investment","Option PNL","Bot PNL","APY"].map((h) => (
                                <th key={h} className={`py-2 px-3 text-xs font-semibold text-slate-400 uppercase tracking-wide whitespace-nowrap ${h === "Token" || h === "Account" ? "text-left" : "text-right"}`}>{h}</th>
                              ))}
                            </tr>
                          </thead>
                          <tbody>
                            {Object.entries(optByToken)
                              // Grouped by token, best-performing account
                              // first, so the split within a coin reads
                              // together instead of scattering across the table.
                              .sort((a, b) => a[1].token.localeCompare(b[1].token) || b[1].pnl - a[1].pnl)
                              .map(([key, b]) => (
                              <Fragment key={key}>
                              <tr className="border-b border-dashed border-slate-100 last:border-0 hover:bg-slate-50/60">
                                <td className="py-2.5 px-3 text-sm font-semibold text-teal-700">
                                  {/* Unfolds into the strategies behind this
                                      row. The figures beside it are their sum,
                                      and a sum cannot say which strategy
                                      earned it. */}
                                  <button
                                    onClick={() => setOpenToken(openToken === key ? null : key)}
                                    title={openToken === key ? "Hide these strategies" : `Show the ${b.strategies} strateg${b.strategies === 1 ? "y" : "ies"} behind this`}
                                    className="inline-flex items-center gap-1.5 hover:underline">
                                    <span className={`text-[10px] text-teal-400 transition-transform ${openToken === key ? "rotate-90" : ""}`}>&#9654;</span>
                                    {b.token}
                                  </button>
                                </td>
                                <td className="py-2.5 px-3 text-left text-sm text-slate-600">{b.account}</td>
                                <td className="py-2.5 px-3 text-right text-sm text-slate-600">{b.strategies}</td>
                                <td className="py-2.5 px-3 text-right text-sm text-slate-600">{b.days || "—"}</td>
                                {/* Where this figure comes from, on the face of it.
                                    It was only ever in a tooltip, and a tooltip
                                    cannot be seen: a coin whose strategies all
                                    record nothing showed a column of dashes under
                                    a total, which reads as arithmetic that does
                                    not add up rather than as a number from
                                    somewhere else entirely. */}
                                <td
                                  className="py-2.5 px-3 text-right text-sm text-slate-600"
                                  title={b.invRecorded
                                    ? `Averaged across the ${b.invRecorded} strateg${b.invRecorded === 1 ? "y" : "ies"} that recorded one — not summed, since the same capital is redeployed`
                                    : "None of this coin's strategies recorded an investment"}
                                >
                                  {b.investment != null ? fmtCcy(b.investment) : "—"}
                                  {b.invRecorded > 0 && (
                                    <span className="mt-0.5 block text-[10px] font-normal text-slate-400">
                                      avg of {b.invRecorded}
                                    </span>
                                  )}
                                </td>
                                <td className={`py-2.5 px-3 text-right text-sm font-bold ${b.pnl >= 0 ? "text-emerald-600" : "text-red-500"}`}>{fmtCcy(b.pnl)}</td>
                                <td
                                  className={`py-2.5 px-3 text-right text-sm font-semibold ${b.botPnl == null ? "text-slate-400" : b.botPnl >= 0 ? "text-emerald-600" : "text-red-500"}`}
                                  title={b.botPnl == null ? "The grid bot did not trade this coin in this window" : ""}
                                >
                                  {b.botPnl == null ? "—" : fmtCcy(b.botPnl)}
                                </td>
                                <td className={`py-2.5 px-3 text-right text-sm font-semibold ${b.apy == null ? "text-slate-400" : b.apy >= 0 ? "text-emerald-600" : "text-red-500"}`}>
                                  {b.apy == null ? "—" : `${b.apy.toFixed(2)}%`}
                                </td>
                              </tr>

                              {openToken === key && (
                                <tr className="border-b border-slate-100 bg-slate-50/70">
                                  <td colSpan={8} className="px-3 pb-4 pt-1">
                                    <table className="w-full text-xs border-collapse">
                                      <thead>
                                        <tr className="border-b border-slate-200">
                                          {["Strategy", "Legs", "Status", "Investment", "Futures PNL", "Options PNL", "Net Booked"].map((h) => (
                                            <th key={h} className={`py-1.5 px-3 text-[10px] font-semibold text-slate-400 uppercase tracking-wide whitespace-nowrap ${h === "Strategy" ? "text-left" : h === "Legs" || h === "Status" ? "text-center" : "text-right"}`}>{h}</th>
                                          ))}
                                        </tr>
                                      </thead>
                                      <tbody>
                                        {[...b.byStrategy.values()]
                                          .sort((x, y) => (x.entry < y.entry ? 1 : x.entry > y.entry ? -1 : 0))
                                          .map((st) => (
                                          <tr key={st.key}
                                              onClick={() => openStrategy(st.gid, st.legId)}
                                              title="Open this strategy in Strategy Analysis"
                                              className="cursor-pointer border-b border-dashed border-slate-100 last:border-0 hover:bg-white">
                                            <td className="py-2 px-3 text-left whitespace-nowrap">
                                              <span className="font-semibold text-slate-700 hover:underline">
                                                {st.entry ? fmt(st.entry) : "\u2014"}
                                              </span>
                                              <span className="text-slate-400"> &rarr; {st.end ? fmt(st.end) : "open"}</span>
                                              {st.types.size > 0 && (
                                                <span className="ml-2 text-[10px] uppercase text-slate-400">{[...st.types].join(" / ")}</span>
                                              )}
                                            </td>
                                            <td className="py-2 px-3 text-center text-slate-500">{st.legs}</td>
                                            <td className="py-2 px-3 text-center">
                                              <span className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${st.open ? "bg-emerald-100 text-emerald-700" : "bg-slate-200 text-slate-600"}`}>
                                                {st.open ? "open" : "closed"}
                                              </span>
                                            </td>
                                            {/* The capital behind this one strategy, as it was
                                                recorded on its legs. Every leg that carries the
                                                figure carries the same one -- checked across the
                                                book: 41 multi-leg structures record it, none
                                                records two different values -- so it is read
                                                once rather than added up, which on a four-legged
                                                structure would report four times the money.
                                                A dash where nothing was entered, never a zero:
                                                $0.00 reads as "no capital behind it". */}
                                            <td className="py-2 px-3 text-right tabular-nums text-slate-600"
                                                title={st.investment != null
                                                  ? "Recorded on this strategy's legs"
                                                  : "No investment recorded on this strategy"}>
                                              {st.investment != null ? fmtCcy(st.investment) : "—"}
                                            </td>
                                            <td className={`py-2 px-3 text-right font-semibold ${st.fut >= 0 ? "text-emerald-600" : "text-red-500"}`}>{fmtCcy(st.fut)}</td>
                                            <td className={`py-2 px-3 text-right font-semibold ${st.opt >= 0 ? "text-emerald-600" : "text-red-500"}`}>{fmtCcy(st.opt)}</td>
                                            <td className={`py-2 px-3 text-right font-bold ${st.net >= 0 ? "text-emerald-600" : "text-red-500"}`}>{fmtCcy(st.net)}</td>
                                          </tr>
                                        ))}
                                        {/* The parts against the whole: this
                                            line must equal the coin row above. */}
                                        <tr className="border-t border-slate-200 font-semibold">
                                          <td className="py-2 px-3 text-left text-slate-500" colSpan={3}>
                                            {b.strategies} strateg{b.strategies === 1 ? "y" : "ies"} &middot; click one to open it
                                          </td>
                                          {/* The average of the column above, not its sum. The
                                              same balance is redeployed strategy after strategy,
                                              so adding it up would report the money as many
                                              times as it was used. Only the strategies that
                                              recorded one are counted -- a dash is a figure
                                              nobody entered, not a strategy that ran on
                                              nothing, and averaging it in as zero would drag
                                              the result toward zero for no reason. */}
                                          <td className="py-2 px-3 text-right tabular-nums text-slate-600"
                                              title={b.invRecorded
                                                ? `Averaged across the ${b.invRecorded} strateg${b.invRecorded === 1 ? "y" : "ies"} above that recorded one — not summed, since the same capital is redeployed`
                                                : "None of these strategies recorded an investment"}>
                                            {b.investment != null ? fmtCcy(b.investment) : "—"}
                                            {b.invRecorded > 0 && (
                                              <span className="mt-0.5 block text-[10px] font-normal text-slate-400">
                                                avg of {b.invRecorded} above
                                              </span>
                                            )}
                                          </td>
                                          <td className="py-2 px-3 text-right text-slate-600">
                                            {fmtCcy([...b.byStrategy.values()].reduce((a, x) => a + x.fut, 0))}
                                          </td>
                                          <td className="py-2 px-3 text-right text-slate-600">
                                            {fmtCcy([...b.byStrategy.values()].reduce((a, x) => a + x.opt, 0))}
                                          </td>
                                          <td className={`py-2 px-3 text-right ${b.pnl >= 0 ? "text-emerald-600" : "text-red-500"}`}>{fmtCcy(b.pnl)}</td>
                                        </tr>
                                      </tbody>
                                    </table>
                                  </td>
                                </tr>
                              )}
                              </Fragment>
                            ))}
                            <tr className="border-t-2 border-slate-200 bg-slate-50 font-bold">
                              <td className="py-2.5 px-3 text-sm text-slate-700" colSpan={2}>TOTAL</td>
                              <td className="py-2.5 px-3 text-right text-sm text-slate-700">{totalStrategies}</td>
                              <td className="py-2.5 px-3 text-right text-sm text-slate-700">{totalDays || "—"}</td>
                              <td className="py-2.5 px-3 text-right text-sm text-slate-700">{totalInvestment ? fmtCcy(totalInvestment) : "—"}</td>
                              <td className={`py-2.5 px-3 text-right text-sm font-bold ${totalOptPnl >= 0 ? "text-emerald-600" : "text-red-500"}`}>{fmtCcy(totalOptPnl)}</td>
                              <td className={`py-2.5 px-3 text-right text-sm font-bold ${totalBotPnl >= 0 ? "text-emerald-600" : "text-red-500"}`}>{fmtCcy(totalBotPnl)}</td>
                              <td className={`py-2.5 px-3 text-right text-sm font-bold ${totalApy == null ? "text-slate-400" : totalApy >= 0 ? "text-emerald-600" : "text-red-500"}`}>
                                {totalApy == null ? "—" : `${totalApy.toFixed(2)}%`}
                              </td>
                            </tr>
                          </tbody>
                        </table>
                      </div>
                    </div>
                  )}
                </>
              );
            })()}
        </div>
        )}

      </div>
    </div>
  );
}

/* ── Sub-components ────────────────────────────────────── */







function SummaryCard({ label, value, colored, big, sub }) {
  const isNeg = colored && typeof value === "string" && value.startsWith("-");
  const valCls = colored ? (isNeg ? "text-red-600" : "text-emerald-600") : "text-slate-800";
  return (
    <div className={`rounded-xl border bg-white p-4 shadow-card ${big ? "border-teal-200" : "border-slate-100"}`}>
      <p className="text-xs font-semibold text-slate-400 uppercase tracking-wide mb-1">{label}</p>
      <p className={`font-extrabold ${big ? "text-2xl" : "text-xl"} ${valCls}`}>{value}</p>
      {/* What the figure rests on. A capital number with no date beside it
          is a number nobody can check. */}
      {sub && <p className="mt-1 text-[11px] leading-tight text-slate-400">{sub}</p>}
    </div>
  );
}

/**
 * The capital behind the book: what it is now, and what it was.
 *
 * Entries are start dates, not ranges. Recording a new amount closes the one
 * before it automatically, because a period ends where the next begins --
 * there is no end date to type, and therefore no way to leave a gap that no
 * strategy belongs to or an overlap where two amounts claim the same day.
 *
 * It sits here, beside the rotation it feeds, rather than on a settings page.
 * The figure has to be kept current for the rotation to mean anything, and a
 * number edited somewhere nobody looks is a number that goes stale.
 */
function CapitalPanel({ periods, form, setForm, onSave, onRemove, busy, error }) {
  const set = (k) => (e) => setForm((f) => ({ ...f, [k]: e.target.value }));
  const ready = form.effective_from && Number(form.amount) > 0;

  return (
    <div className="rounded-xl border border-slate-100 bg-white p-5 shadow-card">
      <h3 className="text-sm font-bold text-slate-700">Capital</h3>
      <p className="mt-0.5 text-xs text-slate-400">
        The funds behind the options book. Record a new amount from the day it changed —
        the amount before it closes on that day by itself.
      </p>

      {error && (
        <p className="mt-3 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">{error}</p>
      )}

      <div className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-4">
        <label className="block">
          <span className="mb-1 block text-[11px] font-semibold text-slate-600">From</span>
          <input type="date" value={form.effective_from} onChange={set("effective_from")}
            className="w-full rounded-lg border border-slate-200 px-3 py-2 text-sm focus:border-teal-400 focus:outline-none" />
        </label>
        <label className="block">
          <span className="mb-1 block text-[11px] font-semibold text-slate-600">Amount</span>
          <input type="number" step="any" min="0" value={form.amount} onChange={set("amount")}
            placeholder="e.g. 150000"
            className="w-full rounded-lg border border-slate-200 px-3 py-2 text-sm tabular-nums focus:border-teal-400 focus:outline-none" />
        </label>
        <label className="block sm:col-span-2">
          <span className="mb-1 block text-[11px] font-semibold text-slate-600">Note <span className="font-normal text-slate-400">optional</span></span>
          <div className="flex gap-2">
            <input type="text" value={form.note} onChange={set("note")}
              placeholder="what changed"
              className="w-full rounded-lg border border-slate-200 px-3 py-2 text-sm focus:border-teal-400 focus:outline-none" />
            <button type="button" onClick={onSave} disabled={busy || !ready}
              className="shrink-0 rounded-lg bg-teal-600 px-4 py-2 text-sm font-bold text-white transition-colors hover:bg-teal-700 disabled:opacity-50">
              {busy ? "Saving…" : "Record"}
            </button>
          </div>
        </label>
      </div>

      {periods.length === 0 ? (
        <p className="mt-4 text-xs text-slate-400">
          Nothing recorded yet, so there is nothing to divide by and the rotation is blank.
        </p>
      ) : (
        <div className="mt-4 overflow-x-auto">
          <table className="w-full min-w-[460px] text-xs">
            <thead>
              <tr className="border-b border-slate-200 text-left text-[10px] uppercase tracking-wide text-slate-400">
                <th className="py-1.5 pr-3 font-semibold">Period</th>
                <th className="py-1.5 pr-3 text-right font-semibold">Amount</th>
                <th className="py-1.5 pr-3 font-semibold">Note</th>
                <th className="py-1.5" />
              </tr>
            </thead>
            <tbody>
              {periods.map((p) => (
                <tr key={p.id ?? p.from} className="border-b border-dashed border-slate-100 last:border-0">
                  <td className="py-2 pr-3 whitespace-nowrap tabular-nums text-slate-600">
                    {fmt(p.from)} <span className="text-slate-400">→ {p.to ? fmt(p.to) : "now"}</span>
                  </td>
                  <td className="py-2 pr-3 text-right font-semibold tabular-nums text-slate-700">{fmtCcy(p.amount)}</td>
                  <td className="py-2 pr-3 text-slate-500">{p.note || "—"}</td>
                  <td className="py-2 text-right">
                    <button type="button" onClick={() => onRemove(p)} disabled={busy}
                      title="Remove this entry"
                      className="rounded px-1.5 py-0.5 text-slate-400 transition-colors hover:bg-red-50 hover:text-red-600 disabled:opacity-40">
                      ✕
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

/* ── Sub-components ────────────────────────────────────── */

function HeaderCard({ label, value, large, children }) {
  return (
    <div className="rounded-xl border border-teal-100 bg-white p-4 shadow-card flex items-center gap-3">
      <span className="h-10 w-10 rounded-xl bg-teal-50 flex items-center justify-center shrink-0">{children}</span>
      <div>
        <p className="text-xs font-semibold text-slate-400 uppercase tracking-wide">{label}</p>
        <p className={`font-bold text-slate-800 ${large ? "text-2xl" : "text-base"}`}>{value}</p>
      </div>
    </div>
  );
}

function SecHead({ color, title, icon }) {
  const ring = { teal: "bg-teal-50", indigo: "bg-indigo-50", purple: "bg-purple-50" }[color];
  const txt  = { teal: "text-teal-600", indigo: "text-indigo-600", purple: "text-purple-600" }[color];
  const ttxt = { teal: "text-teal-700", indigo: "text-indigo-700", purple: "text-purple-700" }[color];
  return (
    <div className="flex items-center gap-2">
      <span className={`h-8 w-8 rounded-lg ${ring} flex items-center justify-center shrink-0`}>
        {icon === "doc" ? (
          <svg className={`h-4 w-4 ${txt}`} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
            <path d="M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2" strokeLinecap="round"/>
          </svg>
        ) : icon === "rtps" ? (
          <svg className={`h-4 w-4 ${txt}`} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
            <path d="M3 17l4-8 4 4 4-6 4 4" strokeLinecap="round" strokeLinejoin="round"/>
          </svg>
        ) : (
          <svg className={`h-4 w-4 ${txt}`} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
            <rect x="2" y="3" width="20" height="14" rx="2"/>
            <path d="M8 21h8M12 17v4" strokeLinecap="round"/>
          </svg>
        )}
      </span>
      <h3 className={`text-sm font-bold ${ttxt}`}>{title}</h3>
    </div>
  );
}

function BotBox({ label, sub, value, signed }) {
  const isNeg = signed && typeof value === "string" && value.startsWith("-");
  return (
    <div className="flex flex-col items-center text-center gap-1 rounded-lg bg-slate-50 p-3">
      <p className="text-xs font-bold text-teal-600 leading-tight">{label}</p>
      <p className="text-[10px] text-slate-400 leading-tight">{sub}</p>
      <p className={`text-sm font-extrabold ${isNeg ? "text-red-600" : "text-slate-800"}`}>{value}</p>
    </div>
  );
}

function DRow({ label, value, colored }) {
  const isNeg = colored && typeof value === "string" && value.startsWith("-");
  const valCls = colored ? (isNeg ? "text-red-600" : "text-emerald-600") : "text-slate-800";
  return (
    <div className="flex items-center justify-between py-2 border-b border-dashed border-slate-100 last:border-0">
      <span className="text-sm text-slate-500 truncate pr-2">{label}</span>
      <span className={`text-sm font-semibold shrink-0 ${valCls}`}>{value}</span>
    </div>
  );
}

function DayKV({ label, value, colored }) {
  const isNeg = colored && typeof value === "string" && value.startsWith("-");
  return (
    <div>
      <p className="text-[10px] text-slate-400 leading-tight">{label}</p>
      <p className={`text-xs font-bold ${colored ? (isNeg ? "text-red-600" : "text-emerald-600") : "text-slate-700"}`}>{value}</p>
    </div>
  );
}

function CalIcon({ sm }) {
  const cls = sm ? "h-4 w-4 text-teal-600" : "h-5 w-5 text-teal-600";
  return (
    <svg className={cls} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
      <rect x="3" y="4" width="18" height="18" rx="2"/>
      <path d="M16 2v4M8 2v4M3 10h18" strokeLinecap="round"/>
    </svg>
  );
}
function TokenBadge({ token }) {
  const COLORS = ["bg-blue-500","bg-purple-500","bg-emerald-500","bg-orange-500","bg-pink-500"];
  const idx = (token || "").split("").reduce((a, c) => a + c.charCodeAt(0), 0) % COLORS.length;
  return (
    <div className={`h-8 w-8 rounded-full ${COLORS[idx]} text-white flex items-center justify-center text-xs font-bold`}>
      {(token || "??").slice(0, 2).toUpperCase()}
    </div>
  );
}
