create table public.claim_request_events (
  id bigint generated always as identity primary key,
  request_id uuid not null references public.or_claim_requests(id) on delete cascade,
  occurred_at timestamptz not null default clock_timestamp(),
  actor_id uuid references public.us_users(id) on delete set null,
  previous_status text,
  status text not null,
  changed_fields text[] not null,
  reason text
);

create index claim_request_events_request_id_idx on public.claim_request_events (request_id, id);
alter table public.claim_request_events enable row level security;
revoke all on public.claim_request_events from public, anon, authenticated;
grant select on public.claim_request_events to authenticated;

create policy claim_request_events_read on public.claim_request_events
  for select to authenticated using (
    public.is_current_user_active()
    and public.check_user_role(auth.uid(), array['superadmin', 'admin', 'sales-tr'])
  );

create function public.record_claim_request_event() returns trigger
language plpgsql security definer set search_path = ''
as $$
declare
  fields text[];
begin
  if tg_op = 'UPDATE' then
    select coalesce(array_agg(entry.key order by entry.key), '{}'::text[]) into fields
    from jsonb_each(to_jsonb(new)) as entry
    where entry.key in ('status', 'created_at', 'claim_type', 'claim_description', 'supporting_url',
      'proposed_snapshot', 'ref_snapshot', 'reviewed_at', 'reviewed_by', 'rejected_reason', 'created_claim_order_id')
      and entry.value is distinct from (to_jsonb(old) -> entry.key);

    if cardinality(fields) = 0 then
      return new;
    end if;
  else
    fields := '{}'::text[];
  end if;

  insert into public.claim_request_events (request_id, actor_id, previous_status, status, changed_fields, reason)
  values (new.id, auth.uid(), case when tg_op = 'UPDATE' then old.status end,
    new.status, fields, new.rejected_reason);
  return new;
end;
$$;

revoke all on function public.record_claim_request_event() from public, anon, authenticated;

create trigger record_claim_request_event
  after insert or update on public.or_claim_requests
  for each row execute function public.record_claim_request_event();

-- Preserve review outcomes already stored by the resubmission and reapproval workflows.
with historical_reviews as (
  select r.id, 'rejected' as status, h.entry
  from public.or_claim_requests r
  cross join lateral jsonb_array_elements(r.rejection_history) h(entry)
  union all
  select r.id, 'approved' as status, h.entry
  from public.or_claim_requests r
  cross join lateral jsonb_array_elements(r.approval_history) h(entry)
)
insert into public.claim_request_events (request_id, occurred_at, actor_id, status, changed_fields, reason)
select h.id, (h.entry ->> 'reviewed_at')::timestamptz, u.id, h.status, array['reviewed_at'], h.entry ->> 'reason'
from historical_reviews h
left join public.us_users u on u.id::text = h.entry ->> 'reviewed_by'
where nullif(h.entry ->> 'reviewed_at', '') is not null;
