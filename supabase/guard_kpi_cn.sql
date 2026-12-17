-- รายละเอียดขาดจุดรายวัน & ค่าปรับ CN รายเดือน (รปภ. รพ.พญาไท บ่อวิน)
-- Paired with guard_kpi_entries: displays per-day shift shortages and CN penalties
-- for whichever month is selected in the Guard KPI summary table.

create table if not exists public.guard_cn_daily (
  year        integer not null check (year between 2020 and 2100),
  month       integer not null check (month between 1 and 12),
  day_date    date not null,
  day_golf    integer not null default 0 check (day_golf >= 0),
  day_guard   integer not null default 0 check (day_guard >= 0),
  night_golf  integer not null default 0 check (night_golf >= 0),
  night_guard integer not null default 0 check (night_guard >= 0),
  note        text not null default '',
  updated_by  text not null default '',
  updated_at  timestamptz not null default now(),
  primary key (year, month, day_date)
);

create table if not exists public.guard_cn_monthly (
  year          integer not null check (year between 2020 and 2100),
  month         integer not null check (month between 1 and 12),
  phone_cnt     integer not null default 0 check (phone_cnt >= 0),
  uniform_cnt   integer not null default 0 check (uniform_cnt >= 0),
  sleep_cnt     integer not null default 0 check (sleep_cnt >= 0),
  complaint_cnt integer not null default 0 check (complaint_cnt >= 0),
  notes         text not null default '',
  updated_by    text not null default '',
  updated_at    timestamptz not null default now(),
  primary key (year, month)
);

alter table public.guard_cn_daily   enable row level security;
alter table public.guard_cn_monthly enable row level security;

revoke all on public.guard_cn_daily, public.guard_cn_monthly from anon;
grant select, insert, update, delete on public.guard_cn_daily, public.guard_cn_monthly to authenticated;

drop policy if exists guard_cn_daily_read   on public.guard_cn_daily;
drop policy if exists guard_cn_daily_insert on public.guard_cn_daily;
drop policy if exists guard_cn_daily_update on public.guard_cn_daily;
drop policy if exists guard_cn_daily_delete on public.guard_cn_daily;
create policy guard_cn_daily_read   on public.guard_cn_daily for select to authenticated using (true);
create policy guard_cn_daily_insert on public.guard_cn_daily for insert to authenticated with check (is_admin());
create policy guard_cn_daily_update on public.guard_cn_daily for update to authenticated using (is_admin()) with check (is_admin());
create policy guard_cn_daily_delete on public.guard_cn_daily for delete to authenticated using (is_admin());

drop policy if exists guard_cn_monthly_read   on public.guard_cn_monthly;
drop policy if exists guard_cn_monthly_insert on public.guard_cn_monthly;
drop policy if exists guard_cn_monthly_update on public.guard_cn_monthly;
drop policy if exists guard_cn_monthly_delete on public.guard_cn_monthly;
create policy guard_cn_monthly_read   on public.guard_cn_monthly for select to authenticated using (true);
create policy guard_cn_monthly_insert on public.guard_cn_monthly for insert to authenticated with check (is_admin());
create policy guard_cn_monthly_update on public.guard_cn_monthly for update to authenticated using (is_admin()) with check (is_admin());
create policy guard_cn_monthly_delete on public.guard_cn_monthly for delete to authenticated using (is_admin());
