// 쿠팡 정산 저장 함수 — 사무실 NAS 의 coupang-sync 프로그램만 호출한다.
//  · 인증: x-sync-token 헤더 = Secret COUPANG_SYNC_TOKEN (32자 이상). JWT 검증은 끄고 배포한다(Verify JWT off).
//  · 쓰는 곳: coupang_revenue_days / coupang_settlement_months / coupang_sync_status / coupang_rg_* 뿐. 삭제 없음.
//  · 기존 데이터가 있는 날짜·월을 "빈 결과"로 덮어쓰지 않는다.
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const MAX_BODY = 5 * 1024 * 1024;
const json = (b: unknown, status = 200) =>
  new Response(JSON.stringify(b), { status, headers: { 'Content-Type': 'application/json' } });

async function sameToken(a: string, b: string) {
  const h = async (s: string) => new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)));
  const [x, y] = await Promise.all([h(a), h(b)]);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

// 은행 계좌 항목 제거 (NAS 에서도 지우지만 한 번 더)
function strip(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(strip);
  if (v && typeof v === 'object') {
    return Object.fromEntries(Object.entries(v).filter(([k]) => !/bank|account/i.test(k)).map(([k, x]) => [k, strip(x)]));
  }
  return v;
}

Deno.serve(async (req) => {
  if (req.method !== 'POST') return json({ error: 'POST only' }, 405);
  const secret = Deno.env.get('COUPANG_SYNC_TOKEN') ?? '';
  if (secret.length < 32 || !(await sameToken(req.headers.get('x-sync-token') ?? '', secret))) {
    return json({ error: 'unauthorized' }, 401);
  }
  const text = await req.text();
  if (text.length > MAX_BODY) return json({ error: 'too large' }, 413);
  let body: any;
  try { body = JSON.parse(text); } catch { return json({ error: 'bad json' }, 400); }

  const sb = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);
  const now = new Date().toISOString();

  if (body.kind === 'status') {
    const row: Record<string, unknown> = { id: 1, last_try: now, message: String(body.message ?? '').slice(0, 300) };
    if (body.ok === true) row.last_ok = now;
    const { error } = await sb.from(body.scope === 'rg' ? 'coupang_rg_status' : 'coupang_sync_status').upsert(row);
    return error ? json({ error: error.message }, 500) : json({ ok: true });
  }

  let table: string, key: string, col: string, entries: { id: string; list: unknown[] }[];
  if (body.kind === 'revenue' && Array.isArray(body.days) && body.days.length <= 62) {
    table = 'coupang_revenue_days'; key = 'day'; col = 'orders';
    entries = body.days.map((d: any) => ({ id: d?.day, list: d?.orders }));
    if (!entries.every((e) => /^\d{4}-\d{2}-\d{2}$/.test(e.id) && Array.isArray(e.list))) return json({ error: 'bad days' }, 400);
  } else if (body.kind === 'settlement' && /^\d{4}-\d{2}$/.test(body.month) && Array.isArray(body.rows)) {
    table = 'coupang_settlement_months'; key = 'month'; col = 'rows';
    entries = [{ id: body.month, list: body.rows }];
  } else if (body.kind === 'rg_orders' && Array.isArray(body.days) && body.days.length <= 62) {
    table = 'coupang_rg_order_days'; key = 'day'; col = 'orders';
    entries = body.days.map((d: any) => ({ id: d?.day, list: d?.orders }));
    if (!entries.every((e) => /^\d{4}-\d{2}-\d{2}$/.test(e.id) && Array.isArray(e.list))) return json({ error: 'bad days' }, 400);
  } else if (body.kind === 'rg_inventory' && /^\d{4}-\d{2}-\d{2}$/.test(body.day) && Array.isArray(body.rows)) {
    table = 'coupang_rg_inventory'; key = 'day'; col = 'rows';
    entries = [{ id: body.day, list: body.rows }];
  } else if ((body.kind === 'rg_returns' || body.kind === 'rg_exchanges') && Array.isArray(body.days) && body.days.length <= 62) {
    table = 'coupang_' + body.kind; key = 'day'; col = 'rows';
    entries = body.days.map((d: any) => ({ id: d?.day, list: d?.rows }));
    if (!entries.every((e) => /^\d{4}-\d{2}-\d{2}$/.test(e.id) && Array.isArray(e.list))) return json({ error: 'bad days' }, 400);
  } else {
    return json({ error: 'bad request' }, 400);
  }

  const { data: old, error: oldErr } = await sb.from(table).select(`${key},cnt`).in(key, entries.map((e) => e.id));
  if (oldErr) return json({ error: oldErr.message }, 500);
  const had = new Set((old ?? []).filter((r: any) => r.cnt > 0).map((r: any) => r[key]));
  const skipped = entries.filter((e) => !e.list.length && had.has(e.id)).map((e) => e.id);
  const rows = entries.filter((e) => !skipped.includes(e.id))
    .map((e) => ({ [key]: e.id, [col]: strip(e.list), cnt: e.list.length, synced_at: now }));
  if (rows.length) {
    const { error } = await sb.from(table).upsert(rows, { onConflict: key });
    if (error) return json({ error: error.message }, 500);
  }
  return json({ ok: true, saved: rows.length, skipped });
});
