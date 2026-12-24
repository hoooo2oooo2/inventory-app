// 쿠팡 매출내역·지급내역·로켓그로스(주문·재고) → Supabase 저장 (사무실 NAS 에서 실행, 설치 패키지 없음, Node 18 이상)
//   node sync.mjs          : INTERVAL_HOURS 마다 계속 실행
//   node sync.mjs --once   : 한 번만 실행
//   node sync.mjs --check  : 쿠팡 연결만 확인(저장 안 함). 응답 "항목 이름"과 건수만 출력
// 키는 같은 폴더의 .env (또는 환경변수)에서만 읽는다. 로그에 키·응답 값은 남기지 않는다.
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';

try {
  for (const line of readFileSync(new URL('./.env', import.meta.url), 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z_]+)\s*=\s*(.*?)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2];
  }
} catch { /* .env 없으면 환경변수만 사용 */ }

const env = process.env;
const CHECK = process.argv.includes('--check');
const ONCE = CHECK || process.argv.includes('--once');
const need = ['COUPANG_VENDOR_ID', 'COUPANG_ACCESS_KEY', 'COUPANG_SECRET_KEY', ...(CHECK ? [] : ['INGEST_URL', 'SYNC_TOKEN'])];
const missing = need.filter((k) => !env[k]);
if (missing.length) { console.error('.env 에 값이 없습니다:', missing.join(', ')); process.exit(1); }

const HOST = 'https://api-gateway.coupang.com';
const REVENUE = '/v2/providers/openapi/apis/api/v1/revenue-history';
const SETTLE = '/v2/providers/marketplace_openapi/apis/api/v1/settlement-histories';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(new Date().toLocaleString('sv-SE', { timeZone: 'Asia/Seoul' }), ...a);

// 로켓그로스 조회 주소 (2026-12-24 사용자 승인)
const RG_BASE = `/v2/providers/rg_open_api/apis/api/v1/vendors/${encodeURIComponent(env.COUPANG_VENDOR_ID)}/rg`;
const RG_ORDERS = RG_BASE + '/orders';
const RG_STOCK = RG_BASE + '/inventory/summaries';
const RETURNS = `/v2/providers/openapi/apis/api/v6/vendors/${encodeURIComponent(env.COUPANG_VENDOR_ID)}/returnRequests`;
const EXCHANGES = `/v2/providers/openapi/apis/api/v4/vendors/${encodeURIComponent(env.COUPANG_VENDOR_ID)}/exchangeRequests`;

// ── 조회 잠금 ── 쿠팡에는 아래 여섯 조회 주소에 GET 만 보낸다. 그 밖의 주소·방식은 보내기 전에 중단.
//  (상품·가격·주문을 바꾸는 요청이 실수로 추가돼도 여기서 막힌다. 이 목록은 늘리지 말 것)
const READ_ONLY_PATHS = Object.freeze([REVENUE, SETTLE, RG_ORDERS, RG_STOCK, RETURNS, EXCHANGES]);
// ── 저장 잠금 ── 가져온 데이터는 우리 Supabase 저장 함수로만 보낸다.
const INGEST_ONLY = 'https://ywbekolvslixidpugepr.supabase.co/functions/v1/coupang-ingest';
if (!CHECK && env.INGEST_URL !== INGEST_ONLY) { console.error('INGEST_URL 이 허용된 주소가 아니라 중단합니다.'); process.exit(1); }

// 로그·상태 메시지에 키가 섞이지 않게 가림
const safe = (msg) => ['COUPANG_ACCESS_KEY', 'COUPANG_SECRET_KEY', 'SYNC_TOKEN']
  .reduce((s, k) => env[k] ? s.split(env[k]).join('***') : s, String(msg));

async function coupang(path, params) {
  if (!READ_ONLY_PATHS.includes(path)) throw new Error('허용되지 않은 쿠팡 요청이라 중단: ' + path);
  const query = new URLSearchParams(params).toString();
  const d = new Date().toISOString();                                   // 2026-12-24T01:02:03.000Z
  const signed = d.slice(2, 19).replace(/[-:]/g, '') + 'Z';             // 261224T010203Z
  const signature = createHmac('sha256', env.COUPANG_SECRET_KEY).update(signed + 'GET' + path + query).digest('hex');
  const res = await fetch(`${HOST}${path}?${query}`, {
    method: 'GET',
    redirect: 'error',                 // 다른 주소로 넘기면 따라가지 않음(인증 헤더 보호)
    headers: {
      Authorization: `CEA algorithm=HmacSHA256, access-key=${env.COUPANG_ACCESS_KEY}, signed-date=${signed}, signature=${signature}`,
      'Content-Type': 'application/json;charset=UTF-8',
      'X-Requested-By': env.COUPANG_VENDOR_ID,
      'X-MARKET': 'KR',
    },
    signal: AbortSignal.timeout(60000),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`쿠팡 ${res.status}: ${text.slice(0, 200)}`);
  await sleep(path.startsWith(RG_BASE) ? 1300 : 300);   // 로켓그로스 주문은 분당 50회 제한
  return JSON.parse(text);
}

const strip = (v) => Array.isArray(v) ? v.map(strip)
  : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).filter(([k]) => !/bank|account/i.test(k)).map(([k, x]) => [k, strip(x)]))
  : v;

const kstDay = (offset) => new Date(Date.now() + 9 * 3600e3 + offset * 864e5).toISOString().slice(0, 10);
const addDays = (day, n) => new Date(Date.parse(day + 'T00:00:00Z') + n * 864e5).toISOString().slice(0, 10);

// 한 기간(최대 28일)의 모든 페이지. 중간에 하나라도 실패하면 예외 → 그 기간은 저장하지 않는다.
async function fetchRevenue(from, to) {
  const all = [];
  let token = '';
  for (let page = 0; page < 2000; page++) {
    const body = await coupang(REVENUE, { vendorId: env.COUPANG_VENDOR_ID, recognitionDateFrom: from, recognitionDateTo: to, token, maxPerPage: '50' });
    if (!Array.isArray(body.data)) throw new Error(`매출내역 응답 형식이 다릅니다 (code ${body.code})`);
    all.push(...body.data);
    if (!body.hasNext) return all;
    if (!body.nextToken || body.nextToken === token) throw new Error('다음 페이지 토큰이 없어 중단');
    token = body.nextToken;
  }
  throw new Error('페이지가 너무 많아 중단');
}

async function fetchSettlement(month) {
  const body = await coupang(SETTLE, { revenueRecognitionYearMonth: month });
  const rows = Array.isArray(body) ? body : body.data;
  if (!Array.isArray(rows)) throw new Error('지급내역 응답 형식이 다릅니다');
  return strip(rows);
}

async function send(payload) {
  const res = await fetch(env.INGEST_URL, {
    method: 'POST',
    redirect: 'error',
    headers: { 'Content-Type': 'application/json', 'x-sync-token': env.SYNC_TOKEN },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(60000),
  });
  if (!res.ok) throw new Error(`저장 ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const out = await res.json();
  if (out.skipped?.length) log('빈 결과라 덮어쓰지 않음:', out.skipped.join(', '));
}

// 처음 받은 응답의 "항목 이름"만 한 번 기록(값은 남기지 않음) — 화면이 읽는 이름과 맞는지 확인용
const shown = new Set();
function showNames(label, obj) {
  if (!obj || shown.has(label)) return;
  shown.add(label);
  log(`${label} 항목:`, Object.keys(obj).join(', '));
}

// ── 로켓그로스 ── 필요한 항목만 골라 저장한다(그 밖의 항목은 버려서 고객 정보가 남지 않게).
const pickOrder = (o) => ({
  orderId: String(o.orderId), paidAt: Number(o.paidAt),
  orderItems: (o.orderItems || []).map((i) => ({ vendorItemId: String(i.vendorItemId), productName: i.productName,
    salesQuantity: Number(i.salesQuantity), unitSalesPrice: Number(i.unitSalesPrice) })),
});
const pickStock = (r) => ({
  vendorItemId: String(r.vendorItemId), externalSkuId: r.externalSkuId ?? null,
  stock: r.inventoryDetails?.totalOrderableQuantity ?? null,
  sales30: r.salesCountMap?.SALES_COUNT_LAST_THIRTY_DAYS ?? null,
});

async function rgPages(path, params) {
  const all = [];
  let token = '';
  for (let page = 0; page < 2000; page++) {
    const body = await coupang(path, token ? { ...params, nextToken: token } : params);
    if (!Array.isArray(body.data)) throw new Error(`로켓그로스 응답 형식이 다릅니다 (code ${body.code})`);
    all.push(...body.data);
    if (!body.nextToken) return all;
    if (body.nextToken === token) throw new Error('다음 페이지 토큰이 같아 중단');
    token = body.nextToken;
  }
  throw new Error('페이지가 너무 많아 중단');
}

// ── 로켓그로스 반품·취소 ── 로켓 주문번호·옵션에 해당하는 것만, 개인정보 없는 항목만 저장
const pickReturn = (r) => ({
  receiptId: String(r.receiptId), orderId: String(r.orderId), type: r.receiptType ?? null, status: r.receiptStatus ?? null,
  createdAt: r.createdAt ?? null, reason1: r.cancelReasonCategory1 ?? null, reason2: r.cancelReasonCategory2 ?? null, fault: r.faultByType ?? null,
  items: (r.returnItems || []).map((i) => ({ vendorItemId: String(i.vendorItemId), name: i.vendorItemName ?? '', count: Number(i.cancelCount ?? i.purchaseCount) })),
});
// 쿠팡이 '시간초과(Read timed out)'를 돌려주면 다시 시도하고, 계속되면 기간을 반으로 나눠 조회
async function returnRows(from, to, extra, tries = 0) {
  try {
    const all = [];
    let token = '';
    for (let page = 0; page < 500; page++) {
      const body = await coupang(RETURNS, { createdAtFrom: from, createdAtTo: to, maxPerPage: 50, ...extra, ...(token ? { nextToken: token } : {}) });
      if (!Array.isArray(body.data)) throw new Error(`반품 응답 형식이 다릅니다 (code ${body.code})`);
      showNames('반품', body.data[0]); showNames('반품상품', body.data[0]?.returnItems?.[0]);
      all.push(...body.data);
      if (!body.nextToken || body.nextToken === token) break;
      token = body.nextToken;
    }
    return all;
  } catch (e) {
    if (!/timed out|timeout|aborted/i.test(String(e.message))) throw e;
    if (tries < 1) { await sleep(3000); return returnRows(from, to, extra, tries + 1); }
    if (from >= to) throw e;
    const half = Math.floor((Date.parse(to) - Date.parse(from)) / 86400e3 / 2);
    const mid = addDays(from, half);
    return [...await returnRows(from, mid, extra), ...await returnRows(addDays(mid, 1), to, extra)];
  }
}
async function runRgReturns(from, today, orderIds, itemIds) {
  while (from <= today) {
    const to = addDays(from, 6) < today ? addDays(from, 6) : today;
    const found = new Map();
    let seen = 0;
    for (const extra of [{ status: 'RU' }, { status: 'UC' }, { status: 'CC' }, { status: 'PR' }, { cancelType: 'CANCEL' }]) {
      for (const r of await returnRows(from, to, extra)) {
        seen++;
        // 주문번호가 같아도 상품이 윙(판매자배송)이면 제외 — 로켓 옵션번호가 있는 상품 줄만 저장
        const items = (r.returnItems || []).filter((i) => itemIds.has(String(i.vendorItemId)));
        if (items.length) found.set(String(r.receiptId), pickReturn({ ...r, returnItems: items }));
      }
    }
    const byDay = new Map();
    for (let d = from; d <= to; d = addDays(d, 1)) byDay.set(d, []);
    for (const r of found.values()) byDay.get(String(r.createdAt).slice(0, 10))?.push(r);
    const entries = [...byDay].map(([day, rows]) => ({ day, rows }));
    await send({ kind: 'rg_returns', days: entries });
    log(`로켓 반품·취소 ${from} ~ ${to}: 쿠팡 응답 ${seen}건 중 로켓그로스 ${found.size}건 저장`);
    from = addDays(to, 1);
  }
}

// ── 로켓그로스 교환 ── 로켓 주문번호에 해당하는 것만, 개인정보 없는 항목만 저장
const pickExchange = (r) => ({
  exchangeId: String(r.exchangeId), orderId: String(r.orderId), status: r.exchangeStatus ?? null, createdAt: r.createdAt ?? null,
  reason: r.reasonCodeText ?? null,
  items: (r.exchangeItemDtoV1s || []).map((i) => ({ vendorItemId: String(i.targetItemId ?? i.orderItemId), name: i.orderItemName ?? i.targetItemName ?? '', count: Number(i.quantity) })),
});
async function runRgExchanges(from, today, orderIds) {
  while (from <= today) {
    const to = addDays(from, 6) < today ? addDays(from, 6) : today;   // 교환 조회는 7일 이내씩
    const found = new Map();
    let token = '', seen = 0;
    for (let page = 0; page < 500; page++) {
      const body = await coupang(EXCHANGES, { createdAtFrom: from + 'T00:00:00', createdAtTo: to + 'T23:59:59', maxPerPage: 50, ...(token ? { nextToken: token } : {}) });
      if (!Array.isArray(body.data)) throw new Error(`교환 응답 형식이 다릅니다 (code ${body.code})`);
      showNames('교환', body.data[0]); showNames('교환상품', body.data[0]?.exchangeItemDtoV1s?.[0]);
      for (const r of body.data) { seen++; if (orderIds.has(String(r.orderId))) found.set(String(r.exchangeId), pickExchange(r)); }
      if (!body.nextToken || body.nextToken === token) break;
      token = body.nextToken;
    }
    const byDay = new Map();
    for (let d = from; d <= to; d = addDays(d, 1)) byDay.set(d, []);
    for (const r of found.values()) byDay.get(String(r.createdAt).slice(0, 10))?.push(r);
    await send({ kind: 'rg_exchanges', days: [...byDay].map(([day, rows]) => ({ day, rows })) });
    if (seen) log(`로켓 교환 ${from} ~ ${to}: 쿠팡 응답 ${seen}건 중 로켓그로스 ${found.size}건 저장`);
    from = addDays(to, 1);
  }
  log('로켓 교환 확인 완료');
}

let rgBackfilled = false;
async function runRg() {
  const today = kstDay(0);
  const days = rgBackfilled ? Number(env.REFRESH_DAYS || 35) : Number(env.BACKFILL_DAYS || 92);
  const start = addDays(today, -(days - 1));
  let from = start;
  const orderIds = new Set(), itemIds = new Set();
  while (from <= today) {
    const to = addDays(from, 27) < today ? addDays(from, 27) : today;
    // 끝 날짜가 빠지지 않게 하루 넓게 요청한 뒤, 결제시각(한국시간)으로 날짜를 나눈다
    const raw = await rgPages(RG_ORDERS, { paidDateFrom: from.replace(/-/g, ''), paidDateTo: addDays(to, 1).replace(/-/g, '') });
    showNames('로켓 주문', raw[0]); showNames('로켓 주문상품', raw[0]?.orderItems?.[0]);
    const byDay = new Map();
    for (let d = from; d <= to; d = addDays(d, 1)) byDay.set(d, new Map());
    for (const o of raw) {
      const at = Number(o.paidAt);
      if (!Number.isFinite(at) || !Array.isArray(o.orderItems)) throw new Error('로켓 주문의 결제시각·상품 항목 이름이 예상과 다릅니다');
      byDay.get(new Date(at + 9 * 3600e3).toISOString().slice(0, 10))?.set(String(o.orderId), pickOrder(o));
    }
    const entries = [...byDay].map(([day, m]) => ({ day, orders: [...m.values()] }));
    for (const e of entries) for (const o of e.orders) { orderIds.add(o.orderId); for (const i of o.orderItems) itemIds.add(i.vendorItemId); }
    for (let i = 0; i < entries.length; i += 7) await send({ kind: 'rg_orders', days: entries.slice(i, i + 7) });
    log(`로켓 주문 ${from} ~ ${to}: ${entries.reduce((a, e) => a + e.orders.length, 0)}건 저장`);
    from = addDays(to, 1);
  }
  const stock = await rgPages(RG_STOCK, {});
  showNames('로켓 재고', stock[0]); showNames('로켓 재고상세', stock[0]?.inventoryDetails); showNames('로켓 판매수', stock[0]?.salesCountMap);
  const rows = stock.map(pickStock);
  if (rows.length && rows.every((r) => r.stock === null)) throw new Error('로켓 재고 수량 항목 이름이 예상과 다릅니다');
  await send({ kind: 'rg_inventory', day: today, rows });
  log(`로켓 재고: ${rows.length}개 옵션 저장`);
  for (const r of rows) itemIds.add(r.vendorItemId);
  // 마지막에 — 반품·교환이 실패해도 주문·재고는 이미 저장됨. 둘은 서로 영향 없음
  const failed = [];
  await runRgReturns(start, today, orderIds, itemIds).catch((e) => failed.push('반품·취소: ' + safe(e.message)));
  await runRgExchanges(start, today, orderIds).catch((e) => failed.push('교환: ' + safe(e.message)));
  if (failed.length) throw new Error(failed.join(' / '));
  rgBackfilled = true;
}

let backfilled = false;
async function runOnce() {
  const end = kstDay(-1);                                   // 어제까지
  const days = backfilled ? Number(env.REFRESH_DAYS || 35) : Number(env.BACKFILL_DAYS || 92);
  let from = addDays(end, -(days - 1));
  while (from <= end) {
    const to = addDays(from, 27) < end ? addDays(from, 27) : end;   // 쿠팡 제한: 조회 기간은 1개월 미만 → 28일씩
    const orders = strip(await fetchRevenue(from, to));
    showNames('주문', orders[0]); showNames('상품', orders[0]?.items?.[0]); showNames('배송비', orders[0]?.deliveryFee);
    const byDay = new Map();
    for (let d = from; d <= to; d = addDays(d, 1)) byDay.set(d, []);
    for (const o of orders) {
      const list = byDay.get(String(o.recognitionDate).slice(0, 10));
      if (!list) throw new Error('매출인식일이 없거나 기간 밖인 주문이 있어 중단');
      list.push(o);
    }
    // 저장 함수의 1회 크기 제한(5MB)에 걸리지 않게 7일씩 나눠 보냄 (날짜 단위라 중간에 끊겨도 하루치는 온전함)
    const entries = [...byDay].map(([day, list]) => ({ day, orders: list }));
    for (let i = 0; i < entries.length; i += 7) await send({ kind: 'revenue', days: entries.slice(i, i + 7) });
    log(`매출 ${from} ~ ${to}: ${orders.length}건 저장`);
    from = addDays(to, 1);
  }
  const [y, m] = kstDay(0).split('-').map(Number);
  for (let i = 0; i < Math.ceil(days / 31) + 1; i++) {
    const month = new Date(Date.UTC(y, m - 1 - i, 1)).toISOString().slice(0, 7);
    const rows = await fetchSettlement(month);
    showNames('지급', rows[0]);
    await send({ kind: 'settlement', month, rows });
    log(`지급 ${month}: ${rows.length}건 저장`);
  }
  backfilled = true;
}

if (CHECK) {
  const day = kstDay(-8);
  const rev = await coupang(REVENUE, { vendorId: env.COUPANG_VENDOR_ID, recognitionDateFrom: addDays(day, -6), recognitionDateTo: day, token: '', maxPerPage: '5' });
  const set = await coupang(SETTLE, { revenueRecognitionYearMonth: kstDay(-40).slice(0, 7) });
  const names = (v) => Object.keys(v || {}).join(', ');
  const first = rev.data?.[0], rows = Array.isArray(set) ? set : set.data;
  log('매출내역 응답 항목:', names(rev));
  log('  주문 항목:', names(first), '| 상품 항목:', names(first?.items?.[0]), '| 배송비 항목:', names(first?.deliveryFee));
  log('지급내역 건수:', rows?.length ?? '형식 다름', '| 항목:', names(rows?.[0]));
} else {
  for (;;) {
    try {
      await runOnce();
      await send({ kind: 'status', ok: true, message: '정상' });
    } catch (e) {
      log('실패:', safe(e.message));
      await send({ kind: 'status', ok: false, message: safe(e.message) }).catch(() => {});
      if (ONCE) process.exitCode = 1;
    }
    // 로켓그로스는 따로 — 실패해도 매출·지급에는 영향 없음
    try {
      await runRg();
      await send({ kind: 'status', scope: 'rg', ok: true, message: '정상' });
    } catch (e) {
      log('로켓 실패:', safe(e.message));
      await send({ kind: 'status', scope: 'rg', ok: false, message: safe(e.message) }).catch(() => {});
      if (ONCE) process.exitCode = 1;
    }
    if (ONCE) break;
    await sleep(Number(env.INTERVAL_HOURS || 6) * 3600e3);
  }
}
