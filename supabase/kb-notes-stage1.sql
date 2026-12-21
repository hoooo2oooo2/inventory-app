-- 업무노트(옵시디언) 읽기 전용 지식 저장소 — 새 테이블 kb_notes 1단계
-- 목적: 옵시디언 노트를 앱 "📚 지식베이스"에서 검색·열람(읽기 전용)하기 위한 새 테이블.
-- 안전성: 새 테이블·새 함수만 만든다. 기존 테이블(products, work_calendar 등)과 기존 정책은 건드리지 않는다.
-- 보호 규칙:
--   · 읽기: 앱에 등록된 직원(app_profiles 행 있음)만. visibility='staff' 노트는 직원 전체, 'master' 노트는 마스터만.
--   · 쓰기(추가/수정/삭제): 마스터만. 직원 계정은 화면에서든 코드에서든 노트를 바꿀 수 없다.
--   · 익명(anon)은 읽기도 쓰기도 불가.
-- 회계 폴더(90_회계)는 DB에 올리지 않는다(올리는 쪽에서 제외).
-- 적용: Supabase 대시보드 > SQL Editor 에서 아래 전체를 한 번에 Run.
-- 되돌리기: 맨 아래 ROLLBACK 블록 실행.
-- 선행 조건: supabase/rls-hardening-stage1.sql 의 함수 is_app_registered() 가 이미 있어야 한다(2026-11-02 적용됨).

create extension if not exists pg_trgm;

-- 마스터 여부 판정 (app_profiles.is_master)
create or replace function public.is_app_master()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (select 1 from public.app_profiles where user_id = auth.uid() and is_master = true);
$$;

revoke execute on function public.is_app_master() from public, anon;
grant execute on function public.is_app_master() to authenticated;

create table public.kb_notes (
  path         text primary key,                                   -- 볼트 기준 상대경로 (예: 10_CS응대/교환·반품 기준 (태양광 조명).md)
  folder       text not null,                                      -- 최상위 폴더 (예: 10_CS응대)
  title        text not null,                                      -- 노트 이름 ([[링크]]가 가리키는 이름)
  body         text not null,                                      -- 마크다운 본문
  visibility   text not null default 'staff' check (visibility in ('staff','master')),
  content_hash text not null,                                      -- 바뀐 노트만 다시 올리기 위한 해시
  updated_at   timestamptz not null default now()
);

create index kb_notes_title_idx  on public.kb_notes using gin (title gin_trgm_ops);
create index kb_notes_body_idx   on public.kb_notes using gin (body  gin_trgm_ops);
create index kb_notes_folder_idx on public.kb_notes (folder);

alter table public.kb_notes enable row level security;

create policy kb_read   on public.kb_notes for select to authenticated
  using (public.is_app_registered() and (visibility = 'staff' or public.is_app_master()));
create policy kb_insert on public.kb_notes for insert to authenticated
  with check (public.is_app_master());
create policy kb_update on public.kb_notes for update to authenticated
  using (public.is_app_master()) with check (public.is_app_master());
create policy kb_delete on public.kb_notes for delete to authenticated
  using (public.is_app_master());

-- ───────── ROLLBACK (문제가 생기면 이 블록만 실행) ─────────
-- drop table public.kb_notes;
-- drop function public.is_app_master();
