/**
 * Durable persistence for the $FISH economy via Supabase (service-role key, so
 * RLS denies everyone else). Survives server restarts/redeploys — without it,
 * an in-memory wipe loses players' bought tickets and the staked prize pool.
 *
 * If SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY are unset this is a NO-OP and the
 * game runs purely in memory (fine for local dev / tests). Writes are
 * fire-and-forget (best-effort, logged on failure); reads happen once at boot.
 *
 * Tables (see supabase/migrations/…_economy_persistence.sql):
 *   wallet_balances(wallet pk, tickets, updated_at)   — spendable tickets/wallet
 *   ticket_deposits(signature pk, wallet, tickets, …) — redeemed txs (anti-replay)
 *   event_state(event_starts_at pk, tickets_staked)   — staked pool per event
 */
const SUPABASE_URL = process.env.SUPABASE_URL || '';
const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || '';

export const storeEnabled = Boolean(SUPABASE_URL && SERVICE_KEY);

const baseHeaders = {
  'Content-Type': 'application/json',
  apikey: SERVICE_KEY,
  Authorization: `Bearer ${SERVICE_KEY}`,
};

function rest(path: string, init: RequestInit & { headers?: Record<string, string> } = {}) {
  return fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    ...init,
    headers: { ...baseHeaders, ...(init.headers ?? {}) },
  });
}

async function upsert(table: string, row: Record<string, unknown>): Promise<void> {
  if (!storeEnabled) return;
  try {
    const res = await rest(table, {
      method: 'POST',
      headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
      body: JSON.stringify(row),
    });
    if (!res.ok) console.error(`[store] upsert ${table} failed:`, res.status, await res.text());
  } catch (err) {
    console.error(`[store] upsert ${table} error:`, err);
  }
}

// ─── writes (fire-and-forget) ───────────────────────────────────────

export function saveBalance(wallet: string, tickets: number): void {
  void upsert('wallet_balances', { wallet, tickets, updated_at: new Date().toISOString() });
}

export function saveStaked(eventStartsAt: number, ticketsStaked: number): void {
  void upsert('event_state', { event_starts_at: eventStartsAt, tickets_staked: ticketsStaked, updated_at: new Date().toISOString() });
}

/** Record a redeemed deposit so a signature can't be re-credited after restart. */
export function recordDeposit(signature: string, wallet: string, tickets: number): void {
  void upsert('ticket_deposits', { signature, wallet, tickets });
}

// ─── reads (once, at boot) ──────────────────────────────────────────

export async function loadBalances(): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (!storeEnabled) return out;
  try {
    const res = await rest('wallet_balances?select=wallet,tickets');
    if (!res.ok) { console.error('[store] loadBalances failed:', res.status); return out; }
    for (const r of (await res.json()) as { wallet: string; tickets: number }[]) out.set(r.wallet, r.tickets);
  } catch (err) {
    console.error('[store] loadBalances error:', err);
  }
  return out;
}

export async function loadStaked(eventStartsAt: number): Promise<number> {
  if (!storeEnabled) return 0;
  try {
    const res = await rest(`event_state?event_starts_at=eq.${eventStartsAt}&select=tickets_staked`);
    if (!res.ok) { console.error('[store] loadStaked failed:', res.status); return 0; }
    const rows = (await res.json()) as { tickets_staked: number }[];
    return rows[0]?.tickets_staked ?? 0;
  } catch (err) {
    console.error('[store] loadStaked error:', err);
    return 0;
  }
}

export async function loadRedeemedSignatures(): Promise<string[]> {
  if (!storeEnabled) return [];
  try {
    const res = await rest('ticket_deposits?select=signature');
    if (!res.ok) { console.error('[store] loadRedeemed failed:', res.status); return []; }
    return ((await res.json()) as { signature: string }[]).map((r) => r.signature);
  } catch (err) {
    console.error('[store] loadRedeemed error:', err);
    return [];
  }
}
