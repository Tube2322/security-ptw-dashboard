-- แบบประเมิน KPI ควบคุมคุณภาพการให้บริการงานรักษาความปลอดภัย (รพ.พญาไท บ่อวิน)
-- Stores raw monthly counts/days per indicator (1..7); scores and overall % are computed
-- deterministically from the deduction rules in soc-guard-kpi.js.

create table if not exists public.guard_kpi_entries (
  year       integer not null check (year between 2020 and 2100),
  item_no    integer not null check (item_no between 1 and 7),
  month      integer not null check (month between 1 and 12),
  input_val  numeric not null check (input_val >= 0),
  note       text not null default '',
  updated_by text not null default '',
  updated_at timestamptz not null default now(),
  primary key (year, item_no, month)
);

alter table public.guard_kpi_entries enable row level security;

revoke all on public.guard_kpi_entries from anon;
grant select, insert, update, delete on public.guard_kpi_entries to authenticated;

drop policy if exists guard_kpi_read   on public.guard_kpi_entries;
drop policy if exists guard_kpi_insert on public.guard_kpi_entries;
drop policy if exists guard_kpi_update on public.guard_kpi_entries;
drop policy if exists guard_kpi_delete on public.guard_kpi_entries;
create policy guard_kpi_read   on public.guard_kpi_entries for select to authenticated using (true);
create policy guard_kpi_insert on public.guard_kpi_entries for insert to authenticated with check (is_admin());
create policy guard_kpi_update on public.guard_kpi_entries for update to authenticated using (is_admin()) with check (is_admin());
create policy guard_kpi_delete on public.guard_kpi_entries for delete to authenticated using (is_admin());
