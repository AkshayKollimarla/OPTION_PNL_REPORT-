import { NextResponse } from "next/server";
import pool from "../../../lib/options-db";
import { executeAlpaca } from "../../../lib/alpaca-execute";
import { isAlpacaKey } from "../../../lib/alpaca";

export const dynamic = "force-dynamic";
// Placing four option legs and waiting for each to fill takes longer than a
// default serverless slice. Running under PM2 there is no hard cap, but the
// intent is recorded here rather than left to chance.
export const maxDuration = 300;

/**
 * Open a structure on Alpaca.
 *
 * Separate from /api/execute, which is Deribit end to end and places real
 * orders. Keeping them apart means adding a venue cannot break the one that
 * is already trading.
 *
 * The legs come from the request because the simulator holds the structure
 * being built, which may not be saved yet. The CREDENTIALS never do: only an
 * account id is accepted and the key is read here, so a key cannot be
 * supplied by whoever calls this.
 *
 * Paper or live follows from that key -- PK reaches paper, AK reaches live --
 * and there is no override. A caller cannot ask for live.
 */
export async function POST(request) {
  let body;
  try { body = await request.json(); }
  catch { return NextResponse.json({ error: "Invalid JSON." }, { status: 400 }); }

  const { account_id, legs, fut_token, fut_qty } = body || {};
  if (!account_id) return NextResponse.json({ error: "An account is required." }, { status: 400 });
  if (!Array.isArray(legs) || !legs.length) {
    return NextResponse.json({ error: "No legs to place." }, { status: 400 });
  }

  let acct;
  try {
    const [rows] = await pool.query(
      `SELECT name, api_key, api_secret FROM trading_accounts WHERE id = ?`, [account_id]);
    if (!rows.length) return NextResponse.json({ error: "No such account." }, { status: 404 });
    acct = rows[0];
  } catch (err) {
    return NextResponse.json({ error: err.message }, { status: 500 });
  }

  if (!isAlpacaKey(acct.api_key)) {
    return NextResponse.json({
      error: `${acct.name} is not an Alpaca account, so this cannot place its orders.`,
      hint: "Deribit structures go through Execute on the simulator, which uses /api/execute.",
    }, { status: 400 });
  }

  try {
    const result = await executeAlpaca({ acct, legs, futToken: fut_token, futQty: fut_qty });
    // 200 even when it stopped part-way. The body says what happened and,
    // more importantly, what is now on the account -- an HTTP error code
    // invites a client to retry, and retrying a half-filled structure places
    // the filled half again.
    return NextResponse.json(result);
  } catch (err) {
    return NextResponse.json({
      ok: false,
      error: `The run failed before it could report: ${err.message}`,
      hint: "Check open orders and positions on Alpaca before trying again.",
      placed: [],
    }, { status: 200 });
  }
}
