import { NextResponse } from "next/server";
import pool, { oncePerDb } from "../../../lib/options-db";
import { periodsOf, dayOf } from "../../../lib/capital";

export const dynamic = "force-dynamic";

const TABLE = "capital_periods";

/**
 * The capital behind the book, as a list of start dates.
 *
 * No end date is stored. A period ends where the next one begins, so the
 * close of one and the open of the next are a single fact and cannot drift
 * into a gap or an overlap -- see lib/capital.js. A row is therefore only
 * ever added, edited or removed; nothing is ever "closed".
 *
 * effective_from is UNIQUE because a day cannot hold two capitals. Entering
 * a date that already exists revises it rather than failing, which is what
 * someone correcting a figure means by typing it again.
 */
const _ensured = globalThis.__capitalEnsured || (globalThis.__capitalEnsured = new Map());

const _create = async () => {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS ${TABLE} (
      id             INT AUTO_INCREMENT PRIMARY KEY,
      effective_from DATE           NOT NULL,
      amount         DECIMAL(18,2)  NOT NULL,
      note           VARCHAR(255)   NULL,
      created_at     TIMESTAMP      NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE KEY uniq_effective_from (effective_from)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
};

// Memoised per database, not per process: each user has their own copy of
// the schema, and a step remembered once would run for whoever asked first
// and be skipped for everyone else.
const ensureTable = () => oncePerDb(_ensured, _create);

export async function GET() {
  try {
    await ensureTable();
    const [rows] = await pool.query(
      `SELECT id, DATE_FORMAT(effective_from, '%Y-%m-%d') AS effective_from, amount, note
         FROM ${TABLE} ORDER BY effective_from`);
    // Returned already closed, so the page and this route cannot disagree
    // about where a period ends.
    return NextResponse.json({ periods: periodsOf(rows) });
  } catch (err) {
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}

/** Record an amount from a date. An existing date is revised, not rejected. */
export async function POST(request) {
  let body;
  try { body = await request.json(); }
  catch { return NextResponse.json({ error: "Invalid JSON." }, { status: 400 }); }

  const from = dayOf(body?.effective_from);
  const amount = Number(body?.amount);
  const note = String(body?.note ?? "").slice(0, 255) || null;

  if (!from) return NextResponse.json({ error: "A start date is required." }, { status: 400 });
  // Zero is refused rather than stored: a capital of zero is a division by
  // zero in the rotation, and "no capital" is said by having no row.
  if (!Number.isFinite(amount) || amount <= 0) {
    return NextResponse.json({ error: "An amount greater than zero is required." }, { status: 400 });
  }

  try {
    await ensureTable();
    await pool.query(
      `INSERT INTO ${TABLE} (effective_from, amount, note) VALUES (?, ?, ?)
       ON DUPLICATE KEY UPDATE amount = VALUES(amount), note = VALUES(note)`,
      [from, amount, note]);
    const [rows] = await pool.query(
      `SELECT id, DATE_FORMAT(effective_from, '%Y-%m-%d') AS effective_from, amount, note
         FROM ${TABLE} ORDER BY effective_from`);
    return NextResponse.json({ ok: true, periods: periodsOf(rows) });
  } catch (err) {
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}

/**
 * Remove one entry.
 *
 * The period before it then runs on through the days it covered, because
 * ends are derived. That is the behaviour wanted when a figure was entered
 * by mistake: deleting the mistake restores what was true before it.
 */
export async function DELETE(request) {
  const { searchParams } = new URL(request.url);
  const id = Number(searchParams.get("id"));
  if (!Number.isFinite(id)) return NextResponse.json({ error: "An id is required." }, { status: 400 });

  try {
    await ensureTable();
    await pool.query(`DELETE FROM ${TABLE} WHERE id = ?`, [id]);
    const [rows] = await pool.query(
      `SELECT id, DATE_FORMAT(effective_from, '%Y-%m-%d') AS effective_from, amount, note
         FROM ${TABLE} ORDER BY effective_from`);
    return NextResponse.json({ ok: true, periods: periodsOf(rows) });
  } catch (err) {
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}
