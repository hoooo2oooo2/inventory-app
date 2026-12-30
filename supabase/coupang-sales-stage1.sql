-- 쿠팡 정산(매출내역·지급내역) 저장소 1단계
-- 새 테이블·새 함수만 만든다. 기존 테이블과 기존 정책은 건드리지 않는다.
-- 보호 규칙
--   · 읽기: coupang_viewers 에 올린 계정(admin·<대표>·<디자인담당>)만. 이 목록은 앱에서 바꿀 수 없다(정책 없음).
--   · 쓰기: 서버 함수(coupang-ingest, service role)만. 앱 계정·익명은 추가/수정/삭제 불가.
--   · 은행 계좌 항목은 NAS 와 서버 함수에서 제거한 뒤 저장한다.
-- 적용: Supabase 대시보드 > SQL Editor 에 전체를 붙여넣고 Run.
--       마지막 결과에 3명(admin·<대표>·<디자인담당>)이 보여야 한다. 다르면 알려줄 것.
-- 되돌리기: 맨 아래 ROLLBACK 블록.

create table if not exists public.coupang_viewers (
  user_id uuid primary key references auth.users(id) on delete cascade
);
alter table public.coupang_viewers enable row level security;   -- 정책 없음 = 앱에서는 읽기·쓰기 모두 불가

create or replace function public.can_view_coupang()
returns boolean language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.coupang_viewers where user_id = auth.uid());
$$;
revoke execute on function public.can_view_coupang() from public, anon;
grant execute on function public.can_view_coupang() to authenticated;

-- 매출내역: 매출인식일 하루 = 1행 (그날의 주문 전체)
create table if not exists public.coupang_revenue_days (
  day       date primary key,
  orders    jsonb not null,
  cnt       integer not null,
  synced_at timestamptz not null default now()
);
-- 지급내역: 매출인식월 1개 = 1행
create table if not exists public.coupang_settlement_months (
  month     text primary key,
  rows      jsonb not null,
  cnt       integer not null,
  synced_at timestamptz not null default now()
);
-- 마지막 가져오기 상태
create table if not exists public.coupang_sync_status (
  id         integer primary key default 1 check (id = 1),
  last_try   timestamptz,
  last_ok    timestamptz,
  message    text
);

alter table public.coupang_revenue_days      enable row level security;
alter table public.coupang_settlement_months enable row level security;
alter table public.coupang_sync_status       enable row level security;

create policy coupang_read on public.coupang_revenue_days      for select to authenticated using (public.can_view_coupang());
create policy coupang_read on public.coupang_settlement_months for select to authenticated using (public.can_view_coupang());
create policy coupang_read on public.coupang_sync_status       for select to authenticated using (public.can_view_coupang());

revoke all on public.coupang_viewers, public.coupang_revenue_days, public.coupang_settlement_months, public.coupang_sync_status from anon;
revoke all on public.coupang_viewers from authenticated;
revoke insert, update, delete, truncate on public.coupang_revenue_days, public.coupang_settlement_months, public.coupang_sync_status from authenticated;

insert into public.coupang_viewers (user_id)
select user_id from public.app_profiles
 where username = 'admin' or username in ('<대표>','<디자인담당>') or name in ('<대표>','<디자인담당>')
on conflict do nothing;

-- 확인: 3명이어야 한다
select p.username, p.name from public.coupang_viewers v join public.app_profiles p using (user_id) order by 1;

-- ───────── ROLLBACK (문제가 생기면 이 블록만 실행) ─────────
-- drop table public.coupang_revenue_days, public.coupang_settlement_months, public.coupang_sync_status, public.coupang_viewers cascade;
-- drop function public.can_view_coupang();
