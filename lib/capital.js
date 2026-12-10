// The capital behind the options book, and how hard it worked.
//
// Capital is recorded as a list of START DATES with an amount. A period runs
// from its own date until the next one begins, and the last one runs to
// today. There is no end date stored anywhere, and that is the point: an end
// written down is an end that can disagree with the next period's start, and
// then the book has either a gap no strategy belongs to or an overlap where
// two amounts both claim the same day. Derived, the close of one period and
// the open of the next are the same fact, so they cannot drift.
//
// Rotation is how many times the capital was turned over: the money put to
// work divided by the money available to put to work. A structure opened for
// $26,000 against $100,000 of capital is a quarter of a turn, and four such
// structures in a month are one turn in that month.
//
// Which makes the denominator the whole difficulty, because it changes. A
// range covering two capital periods has no single denominator, so each
// period is divided by its OWN capital and the turns are added. $1.8M
// deployed against $100k is 18 turns; $1.3M later against $150k is another
// 8.7; the answer is 26.7 and not $3.1M over either figure. Where a range
// sits inside one period this is the plain division it looks like.

const num = (v) => {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

/** A YYYY-MM-DD, or null for anything that is not one. */
export function dayOf(value) {
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(String(value ?? "").trim());
  if (m) return m[1];
  const d = new Date(value);
  if (isNaN(d)) return null;
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/**
 * The recorded amounts, as periods with a derived end.
 *
 * `to` is the day before the next period opens, so the two never overlap, and
 * null on the last one, which runs to whenever "now" is. Entries with no
 * usable date or a non-positive amount are dropped rather than guessed at: a
 * capital of zero would make a rotation of infinity.
 */
export function periodsOf(rows) {
  const clean = (rows || [])
    .map((r) => ({ id: r.id ?? null, from: dayOf(r.effective_from ?? r.from), amount: num(r.amount), note: r.note ?? null }))
    .filter((r) => r.from && r.amount !== null && r.amount > 0)
    .sort((a, b) => a.from.localeCompare(b.from));

  // Two entries on one day: the later row wins. A day cannot hold two
  // capitals, and the one entered last is the correction.
  const byDay = new Map();
  for (const r of clean) byDay.set(r.from, r);
  const list = [...byDay.values()].sort((a, b) => a.from.localeCompare(b.from));

  return list.map((r, i) => ({
    ...r,
    to: i + 1 < list.length ? dayBefore(list[i + 1].from) : null,
  }));
}

function dayBefore(iso) {
  const d = new Date(`${iso}T00:00:00Z`);
  if (isNaN(d)) return null;
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}

/** The capital in force on a day, or null before the first period begins. */
export function capitalOn(periods, day) {
  const d = dayOf(day);
  if (!d) return null;
  let hit = null;
  for (const p of periods || []) {
    if (p.from <= d && (p.to === null || d <= p.to)) { hit = p; break; }
  }
  return hit;
}

/**
 * How many times the capital turned over, and the working behind it.
 *
 * @param entries [{ amount, day }] one per STRATEGY -- the capital that
 *   strategy put to work, on the day it was opened. One per strategy and not
 *   per leg: a four-legged structure records the same figure on several of
 *   its legs, and counting them would report four times the money.
 * @param periods from periodsOf
 * @param range   { from, to } the dates on screen, either end optional
 *
 * Each strategy is attributed to the period its ENTRY DAY falls in -- the day
 * the capital was committed. A strategy opened before any capital was
 * recorded belongs to no period and is counted in `unattributed` rather than
 * being folded into the first one, which would make capital that did not
 * exist yet look as though it had been turned over.
 */
export function rotation(entries, periods, range = {}) {
  const from = dayOf(range.from);
  const to = dayOf(range.to);
  // Idempotent: periodsOf reads `from` as readily as `effective_from`, so a
  // caller may pass raw rows or periods already derived.
  const list = periodsOf(periods);

  const buckets = new Map();      // period.from -> deployed
  let unattributed = 0;
  let unattributedCount = 0;
  let deployed = 0;
  let counted = 0;

  for (const e of entries || []) {
    const day = dayOf(e.day);
    const amount = num(e.amount);
    if (!day || amount === null || amount <= 0) continue;
    if (from && day < from) continue;
    if (to && day > to) continue;

    deployed += amount;
    counted += 1;

    const p = capitalOn(list, day);
    if (!p) { unattributed += amount; unattributedCount += 1; continue; }
    buckets.set(p.from, (buckets.get(p.from) || 0) + amount);
  }

  const parts = list
    .filter((p) => buckets.has(p.from))
    .map((p) => ({
      from: p.from,
      to: p.to,
      capital: p.amount,
      deployed: round2(buckets.get(p.from)),
      turns: round(buckets.get(p.from) / p.amount, 4),
    }));

  // Null rather than zero when nothing could be attributed: zero turns is a
  // result -- capital sitting idle -- and "no capital recorded" is not one.
  const turns = parts.length ? round(parts.reduce((a, p) => a + p.turns, 0), 4) : null;

  return {
    turns,
    parts,
    // Everything in range, and the part of it the turns were actually
    // worked out from. They differ when money was put to work before any
    // capital was recorded, and showing the wrong one next to the turns
    // invites the reader to divide and get a different answer: 5.60x beside
    // $3,095,545 does not reconcile against any capital figure on the card.
    deployed: round2(deployed),
    attributed: round2(deployed - unattributed),
    counted,
    attributedCount: counted - unattributedCount,
    unattributed: round2(unattributed),
    unattributedCount,
  };
}

const round = (v, dp) => Math.round(v * 10 ** dp) / 10 ** dp;
const round2 = (v) => round(v, 2);

/**
 * The capital figure to show beside the rotation.
 *
 * The amount in force at the END of the range, which is what "the capital
 * behind this" means when someone is looking at a period that has finished,
 * and the current amount when they are looking at today. `spans` says whether
 * the range crossed a change, so the card can admit that one number does not
 * describe the whole of it.
 */
export function capitalForRange(periods, range = {}, today = dayOf(new Date())) {
  const list = periodsOf(periods);
  if (!list.length) return { amount: null, from: null, spans: 0 };

  const end = dayOf(range.to) || today;
  const start = dayOf(range.from) || list[0].from;

  const touched = list.filter((p) => p.from <= end && (p.to === null || p.to >= start));
  const current = capitalOn(list, end) || touched[touched.length - 1] || list[list.length - 1];

  return { amount: current.amount, from: current.from, to: current.to, spans: touched.length };
}
