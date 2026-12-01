-- 앱 비밀값 보관 테이블 (스마트택배 API 키 등) — Supabase SQL Editor에서 한 번만 실행
--   · RLS 를 켜고 정책을 하나도 만들지 않는다 → anon / authenticated(로그인 사용자) 는 읽기·쓰기 모두 불가.
--   · 서버 함수(service role)만 접근한다: sweettracker-key(마스터가 키 변경) / carrot-track / return-track(키 읽기).
--   · 저장소가 public 이므로 키 값은 절대 이 파일·index.html 에 넣지 않는다.
create table if not exists public.app_secrets (
  name        text primary key,
  value       text not null,
  updated_at  timestamptz not null default now(),
  updated_by  uuid
);
alter table public.app_secrets enable row level security;
revoke all on table public.app_secrets from anon, authenticated;
