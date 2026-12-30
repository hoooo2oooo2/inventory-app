-- 로켓그로스(주문·재고) 저장소 — 새 테이블·새 함수만 만든다. 기존 테이블·정책은 건드리지 않는다.
--   · 읽기: coupang-sales-stage1 의 3명(admin·<대표>·<디자인담당>) + <지정직원>
--   · <지정직원>은 로켓그로스만 볼 수 있다(윙 매출·지급내역 테이블은 그대로 3명만).
--   · 쓰기: 서버 함수(coupang-ingest)만.
-- 적용: Supabase SQL Editor 에서 전체 Run (한 번만). 마지막 결과에 '<지정직원>' 1줄이 보여야 한다.
-- 되돌리기: 맨 아래 ROLLBACK 블록.

create table if not exists public.coupang_rg_viewers (
  user_id uuid primary key references auth.users(id) on delete cascade
);
alter table public.coupang_rg_viewers enable row level security;   -- 정책 없음 = 앱에서 읽기·쓰기 불가

create or replace function public.can_view_coupang_rg()
returns boolean language sql stable security definer set search_path = public as $$
  select public.can_view_coupang() or exists (select 1 from public.coupang_rg_viewers where user_id = auth.uid());
$$;
revoke execute on function public.can_view_coupang_rg() from public, anon;
grant execute on function public.can_view_coupang_rg() to authenticated;

-- 결제일 하루 = 1행
create table if not exists public.coupang_rg_order_days (
  day date primary key, orders jsonb not null, cnt integer not null, synced_at timestamptz not null default now()
);
-- 재고: 하루 1행(그날 마지막으로 가져온 값)
create table if not exists public.coupang_rg_inventory (
  day date primary key, rows jsonb not null, cnt integer not null, synced_at timestamptz not null default now()
);
-- 반품·취소: 접수일 하루 = 1행 (이름·연락처·주소·자유 입력 사유는 저장하지 않는다)
create table if not exists public.coupang_rg_returns (
  day date primary key, rows jsonb not null, cnt integer not null, synced_at timestamptz not null default now()
);
-- 교환: 접수일 하루 = 1행 (같은 원칙 — 고객 정보 저장 안 함)
create table if not exists public.coupang_rg_exchanges (
  day date primary key, rows jsonb not null, cnt integer not null, synced_at timestamptz not null default now()
);
create table if not exists public.coupang_rg_status (
  id integer primary key default 1 check (id = 1), last_try timestamptz, last_ok timestamptz, message text
);

alter table public.coupang_rg_order_days enable row level security;
alter table public.coupang_rg_inventory  enable row level security;
alter table public.coupang_rg_status     enable row level security;
alter table public.coupang_rg_returns    enable row level security;
alter table public.coupang_rg_exchanges  enable row level security;
create policy coupang_rg_read on public.coupang_rg_exchanges  for select to authenticated using (public.can_view_coupang_rg());
revoke all on public.coupang_rg_exchanges from anon;
revoke insert, update, delete, truncate on public.coupang_rg_exchanges from authenticated;
create policy coupang_rg_read on public.coupang_rg_returns    for select to authenticated using (public.can_view_coupang_rg());
revoke all on public.coupang_rg_returns from anon;
revoke insert, update, delete, truncate on public.coupang_rg_returns from authenticated;
create policy coupang_rg_read on public.coupang_rg_order_days for select to authenticated using (public.can_view_coupang_rg());
create policy coupang_rg_read on public.coupang_rg_inventory  for select to authenticated using (public.can_view_coupang_rg());
create policy coupang_rg_read on public.coupang_rg_status     for select to authenticated using (public.can_view_coupang_rg());

revoke all on public.coupang_rg_viewers, public.coupang_rg_order_days, public.coupang_rg_inventory, public.coupang_rg_status from anon;
revoke all on public.coupang_rg_viewers from authenticated;
revoke insert, update, delete, truncate on public.coupang_rg_order_days, public.coupang_rg_inventory, public.coupang_rg_status from authenticated;

insert into public.coupang_rg_viewers (user_id)
select user_id from public.app_profiles where username = '<지정직원>' or name = '<지정직원>'
on conflict do nothing;

select p.username, p.name from public.coupang_rg_viewers v join public.app_profiles p using (user_id);

-- ───────── ROLLBACK ─────────
-- drop table public.coupang_rg_exchanges, public.coupang_rg_returns, public.coupang_rg_order_days, public.coupang_rg_inventory, public.coupang_rg_status, public.coupang_rg_viewers cascade;
-- drop function public.can_view_coupang_rg();
