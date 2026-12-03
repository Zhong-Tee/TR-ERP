create table public.sales_targets (
  period text not null,
  period_start date not null,
  amount numeric(14,2) not null check (amount between 0 and 999999999999.99),
  primary key (period, period_start),
  check (
    period = 'day'
    or (period = 'month' and extract(day from period_start) = 1)
    or (period = 'year' and extract(doy from period_start) = 1)
  )
);

alter table public.sales_targets enable row level security;
revoke all on public.sales_targets from public, anon, authenticated;
grant select, insert, update on public.sales_targets to authenticated;

create policy sales_targets_read on public.sales_targets
  for select to authenticated using (true);

create policy sales_targets_insert on public.sales_targets
  for insert to authenticated with check (
    exists (select 1 from public.us_users where id = auth.uid() and role in ('superadmin', 'admin'))
  );

create policy sales_targets_update on public.sales_targets
  for update to authenticated using (
    exists (select 1 from public.us_users where id = auth.uid() and role in ('superadmin', 'admin'))
  );
