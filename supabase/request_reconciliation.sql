-- คำขอ 3 หัวข้อ ↔ อีเมลอนุมัติ: shared cloud storage so every admin/viewer sees the same
-- reconciled cases across devices, organized into monthly snapshots + weekly rounds
-- (mirrors cctv_checks weekly pattern without duplicating email payloads per round).

create table if not exists public.request_cases (
  case_key        text primary key,
  topic           text not null check (topic in ('parking', 'acc', 'cctv')),
  form_id         text not null,
  completed_date  date,
  completed_month text not null default '',
  completed_iso   text not null default '',
  completed_ms    bigint,
  status          text not null default 'no_email' check (status in ('approved', 'rejected', 'pending', 'notified', 'no_email')),
  has_bounce      boolean not null default false,
  email_count     integer not null default 0,
  form_data       jsonb not null default '{}'::jsonb,
  steps           jsonb not null default '[]'::jsonb,
  emails          jsonb not null default '[]'::jsonb,
  updated_by      text not null default '',
  updated_at      timestamptz not null default now()
);

create index if not exists request_cases_month_topic_idx
  on public.request_cases (completed_month desc, topic, completed_ms desc);

create table if not exists public.request_rounds (
  id          uuid primary key default gen_random_uuid(),
  round_month text not null,
  round_date  date not null,
  note        text not null default '',
  saved_by    text not null default '',
  stats       jsonb not null default '{}'::jsonb,
  case_keys   jsonb not null default '[]'::jsonb,
  created_at  timestamptz not null default now()
);

create index if not exists request_rounds_month_date_idx
  on public.request_rounds (round_month desc, round_date asc, created_at asc);

alter table public.request_cases  enable row level security;
alter table public.request_rounds enable row level security;

revoke all on public.request_cases, public.request_rounds from anon;
grant select, insert, update, delete on public.request_cases, public.request_rounds to authenticated;

drop policy if exists request_cases_read   on public.request_cases;
drop policy if exists request_cases_insert on public.request_cases;
drop policy if exists request_cases_update on public.request_cases;
drop policy if exists request_cases_delete on public.request_cases;
create policy request_cases_read   on public.request_cases for select to authenticated using (true);
create policy request_cases_insert on public.request_cases for insert to authenticated with check (is_admin());
create policy request_cases_update on public.request_cases for update to authenticated using (is_admin()) with check (is_admin());
create policy request_cases_delete on public.request_cases for delete to authenticated using (is_admin());

drop policy if exists request_rounds_read   on public.request_rounds;
drop policy if exists request_rounds_insert on public.request_rounds;
drop policy if exists request_rounds_update on public.request_rounds;
drop policy if exists request_rounds_delete on public.request_rounds;
create policy request_rounds_read   on public.request_rounds for select to authenticated using (true);
create policy request_rounds_insert on public.request_rounds for insert to authenticated with check (is_admin());
create policy request_rounds_update on public.request_rounds for update to authenticated using (is_admin()) with check (is_admin());
create policy request_rounds_delete on public.request_rounds for delete to authenticated using (is_admin());
