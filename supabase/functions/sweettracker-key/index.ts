// 스마트택배 API 키 관리 — 마스터 전용
//   앱 [🚚 송장번호 조회] 팝업 → "🔑 API 키 변경" 이 호출한다.
//   body: { action: 'status' }            → 키 등록 여부·끝 4자리·변경일시만 돌려준다(키 전체는 절대 돌려주지 않음)
//         { action: 'set', key: '...' }   → 새 키 저장 (carrot-track / return-track 이 이 값을 먼저 사용)
//         { action: 'clear' }             → 앱에 저장한 키 삭제 → 다시 서버 Secret(SWEETTRACKER_KEY) 사용
//   · 호출자 로그인 토큰을 검증하고 app_profiles.is_master = true 인 마스터만 허용한다.
//   · 키는 RLS 로 잠긴 app_secrets 테이블에만 저장한다(supabase/app-secrets.sql). 로그·응답에 남기지 않는다.
// 필요한 Secret: 없음 (SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY 는 자동 제공)
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const json = (b: unknown, status = 200) =>
  new Response(JSON.stringify(b), { status, headers: { ...CORS, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
const NAME = 'sweettracker_key';

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  if (req.method !== 'POST') return json({ error: 'POST 요청만 허용됩니다.' }, 405);

  const url = Deno.env.get('SUPABASE_URL'), svc = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  if (!url || !svc) return json({ error: '서버 설정 오류입니다.' }, 500);
  const sb = createClient(url, svc, { auth: { persistSession: false, autoRefreshToken: false } });

  // 1) 로그인 확인
  const token = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
  if (!token) return json({ error: '로그인이 필요합니다.' }, 401);
  const { data: ures } = await sb.auth.getUser(token);
  const caller = ures && ures.user;
  if (!caller) return json({ error: '로그인이 필요합니다.' }, 401);

  // 2) 마스터 확인
  const { data: me, error: meErr } = await sb.from('app_profiles').select('is_master').eq('user_id', caller.id).maybeSingle();
  if (meErr) return json({ error: '권한을 확인하지 못했습니다.' }, 500);
  if (!me || me.is_master !== true) return json({ error: '마스터 계정만 사용할 수 있습니다.' }, 403);

  let body: any = {};
  try { body = await req.json(); } catch { body = {}; }
  const action = String(body && body.action || 'status');

  if (action === 'status') {
    const { data, error } = await sb.from('app_secrets').select('value,updated_at').eq('name', NAME).maybeSingle();
    if (error) return json({ error: '키 보관 테이블(app_secrets)이 아직 만들어지지 않았어요. supabase/app-secrets.sql 을 먼저 실행해 주세요.', needSetup: true }, 500);
    const envSet = !!Deno.env.get('SWEETTRACKER_KEY');
    if (!data) return json({ ok: true, stored: false, envSet });
    const v = String(data.value || '');
    return json({ ok: true, stored: true, tail: v.slice(-4), updatedAt: data.updated_at, envSet });
  }

  if (action === 'set') {
    const key = String(body && body.key || '').trim();
    // 영문·숫자·-_ 만, 길이 16~80 (키 형식이 아닌 값이 들어가 조회가 전부 실패하는 사고 방지)
    if (!/^[A-Za-z0-9_\-]{16,80}$/.test(key)) return json({ error: '키 형식이 올바르지 않습니다. 스마트택배에서 받은 키를 그대로 붙여넣어 주세요(공백·따옴표 제외).' }, 400);
    const now = new Date().toISOString();
    const { error } = await sb.from('app_secrets').upsert({ name: NAME, value: key, updated_at: now, updated_by: caller.id }, { onConflict: 'name' });
    if (error) return json({ error: '키를 저장하지 못했습니다. app_secrets 테이블이 만들어졌는지 확인해 주세요.' }, 500);
    return json({ ok: true, stored: true, tail: key.slice(-4), updatedAt: now });
  }

  if (action === 'clear') {
    const { error } = await sb.from('app_secrets').delete().eq('name', NAME);
    if (error) return json({ error: '키를 삭제하지 못했습니다.' }, 500);
    return json({ ok: true, stored: false, envSet: !!Deno.env.get('SWEETTRACKER_KEY') });
  }

  return json({ error: '알 수 없는 요청입니다.' }, 400);
});
