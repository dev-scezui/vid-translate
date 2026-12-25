-- Show visitors' IP addresses in the admin dashboard. Each one is kept for 30 days,
-- then erased; the rest of the page view stays for 400 days, as before. The privacy
-- policy (public/privacy.html) gives both periods: change them together.
--
-- Run this before the new code is deployed: that code stores the address with every
-- view, which fails without this column. The old code ignores all of this.

alter table public.page_views add column if not exists ip inet;
create index if not exists page_views_with_ip on public.page_views (created_at) where ip is not null;

-- The 100 addresses seen most recently in the last p_days days, today included
-- (days are UTC, as in get_analytics). `source` is where the address last came from.
create or replace function public.get_visitors(p_days integer)
returns jsonb language sql stable as $$
  select coalesce(jsonb_agg(jsonb_build_object(
    'ip', host(ip), 'views', views, 'lastSeen', last_seen, 'device', device, 'source', source
  ) order by last_seen desc, ip), '[]')
  from (
    select ip, count(*) as views, max(created_at) as last_seen,
           (array_agg(device order by created_at desc))[1] as device,
           (array_agg(source order by created_at desc) filter (where source is not null))[1] as source
    from public.page_views
    where ip is not null
      and created_at >= (date_trunc('day', now() at time zone 'utc') - make_interval(days => greatest(1, least(p_days, 180)) - 1)) at time zone 'utc'
    group by ip
    order by last_seen desc, ip
    limit 100
  ) t
$$;

-- Forget old visits, and the IP address of the ones that stay. Called periodically by the app.
create or replace function public.purge_old_page_views()
returns integer language sql as $$
  update public.page_views set ip = null where ip is not null and created_at < now() - interval '30 days';
  with gone as (delete from public.page_views where created_at < now() - interval '400 days' returning 1)
  select count(*)::integer from gone
$$;

revoke all on function public.get_visitors(integer) from public;
do $$ begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    revoke all on function public.get_visitors(integer) from anon, authenticated;
    grant execute on function public.get_visitors(integer) to service_role;
  end if;
end $$;
