-- Analytics for the admin dashboard: visits to the site's pages, plus one function
-- that sums them up together with the sign-ups and jobs already in the database.
--
-- Safe to run before the new code is deployed: the old code ignores all of this.

-- One row per page view. No IP address and no cookie: `visitor` is a one-way code
-- the server makes from the IP address and browser, with a key that changes every
-- day (see src/analytics.js), so it can't follow anyone from one day to the next.
create table if not exists public.page_views (
  id         bigint generated always as identity primary key,
  created_at timestamptz not null default now(),
  path       text not null,
  visitor    text not null,
  -- Whether this view started a visit, rather than following a link on the site
  -- itself or coming back from signing in or paying.
  entry      boolean not null,
  -- Where the visit came from: a utm_source, or the linking site's host. null = typed in, or unknown.
  source     text,
  device     text not null check (device in ('desktop', 'mobile', 'tablet'))
);
create index if not exists page_views_created on public.page_views (created_at);
create index if not exists jobs_created on public.jobs (created_at);
alter table public.page_views enable row level security;

-- Everything the dashboard shows for the last p_days days, today included. Days
-- are UTC, like the monthly quotas. `previous` covers the p_days before that, up
-- to the same time of day as now, so a day that isn't over is compared fairly.
-- A visitor counts once per day: someone who comes on two days counts twice.
create or replace function public.get_analytics(p_days integer)
returns jsonb language sql stable as $$
  with range as (
    select r.days, r.since, r.since - make_interval(days => r.days) as prev_since, now() - make_interval(days => r.days) as prev_until
    from (
      select d.days, (date_trunc('day', now() at time zone 'utc') - make_interval(days => d.days - 1)) at time zone 'utc' as since
      from (select greatest(1, least(p_days, 180)) as days) d
    ) r
  ),
  views as (
    select v.*, v.created_at >= r.since as current, (v.created_at at time zone 'utc')::date as day
    from public.page_views v, range r
    where v.created_at >= r.since or (v.created_at >= r.prev_since and v.created_at < r.prev_until)
  ),
  signups as (
    select u.created_at >= r.since as current, (u.created_at at time zone 'utc')::date as day
    from public.users u, range r
    where u.created_at >= r.since or (u.created_at >= r.prev_since and u.created_at < r.prev_until)
  ),
  work as (
    select j.user_id, j.input, j.video, j.duration_sec, j.error, j.created_at >= r.since as current,
           (j.created_at at time zone 'utc')::date as day,
           -- The message pipeline.js stores when the user leaves before the result is ready.
           case when j.status = 'error' and j.error like 'Cancelled:%' then 'cancelled'
                when j.status = 'error' then 'failed'
                when j.status = 'done'  then 'done'
                else 'running' end as outcome
    from public.jobs j, range r
    where j.created_at >= r.since or (j.created_at >= r.prev_since and j.created_at < r.prev_until)
  ),
  totals as (
    select p.current, jsonb_build_object(
      'views',        (select count(*) from views v where v.current = p.current),
      'visitors',     (select count(distinct v.visitor) from views v where v.current = p.current),
      'signups',      (select count(*) from signups s where s.current = p.current),
      'activeUsers',  (select count(distinct w.user_id) from work w where w.current = p.current),
      'translations', (select count(*) from work w where w.current = p.current and w.outcome = 'done'),
      'failed',       (select count(*) from work w where w.current = p.current and w.outcome = 'failed'),
      'cancelled',    (select count(*) from work w where w.current = p.current and w.outcome = 'cancelled'),
      'minutes',      (select coalesce(round(sum(w.duration_sec)::numeric / 60), 0) from work w where w.current = p.current and w.outcome = 'done')
    ) as sums
    from (values (true), (false)) p (current)
  )
  select jsonb_build_object(
    'days',         r.days,
    'previousFrom', r.prev_since,
    'trackedSince', (select min(created_at) from public.page_views),
    'current',      (select sums from totals where current),
    'previous',     (select sums from totals where not current),
    'daily', (
      select jsonb_agg(jsonb_build_object(
        'day',          to_char(d, 'YYYY-MM-DD'),
        'views',        (select count(*) from views v where v.current and v.day = d::date),
        'visitors',     (select count(distinct v.visitor) from views v where v.current and v.day = d::date),
        'signups',      (select count(*) from signups s where s.current and s.day = d::date),
        'translations', (select count(*) from work w where w.current and w.day = d::date and w.outcome = 'done')
      ) order by d)
      from generate_series(r.since at time zone 'utc', now() at time zone 'utc', interval '1 day') d
    ),
    'sources', (
      select coalesce(jsonb_agg(jsonb_build_object('name', name, 'count', n) order by n desc, name), '[]')
      from (select source as name, count(distinct visitor) as n from views where current and entry group by 1 order by 2 desc, 1 limit 10) t
    ),
    'pages', (
      select coalesce(jsonb_agg(jsonb_build_object('name', name, 'count', n) order by n desc, name), '[]')
      from (select path as name, count(*) as n from views where current group by 1 order by 2 desc, 1 limit 10) t
    ),
    'devices', (
      select coalesce(jsonb_agg(jsonb_build_object('name', name, 'count', n) order by n desc, name), '[]')
      from (select device as name, count(distinct visitor) as n from views where current group by 1) t
    ),
    'languages', (
      select coalesce(jsonb_agg(jsonb_build_object('name', name, 'count', n) order by n desc, name), '[]')
      from (select input ->> 'targetLanguage' as name, count(*) as n from work where current and outcome = 'done' group by 1 order by 2 desc, 1 limit 10) t
    ),
    'platforms', (
      select coalesce(jsonb_agg(jsonb_build_object('name', name, 'count', n) order by n desc, name), '[]')
      from (select video ->> 'platform' as name, count(*) as n from work where current and outcome = 'done' group by 1 order by 2 desc, 1 limit 10) t
    ),
    'errors', (
      select coalesce(jsonb_agg(jsonb_build_object('name', name, 'count', n) order by n desc, name), '[]')
      from (select left(error, 200) as name, count(*) as n from work where current and outcome = 'failed' group by 1 order by 2 desc, 1 limit 10) t
    ),
    -- Every account there is now, whatever the range.
    'plans', (
      select coalesce(jsonb_agg(jsonb_build_object('name', p.name, 'count', u.users, 'subscribed', u.subscribed) order by p.sort), '[]')
      from public.plans p
      cross join lateral (
        select count(*) as users,
               count(*) filter (where subscription_status in ('active', 'trialing', 'past_due')) as subscribed
        from public.users where plan = p.id
      ) u
    )
  )
  from range r
$$;

-- Forget old visits. Called periodically by the app.
create or replace function public.purge_old_page_views()
returns integer language sql as $$
  with gone as (delete from public.page_views where created_at < now() - interval '400 days' returning 1)
  select count(*)::integer from gone
$$;

revoke all on function public.get_analytics(integer), public.purge_old_page_views() from public;
do $$ begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    revoke all on function public.get_analytics(integer), public.purge_old_page_views() from anon, authenticated;
    grant execute on function public.get_analytics(integer), public.purge_old_page_views() to service_role;
  end if;
end $$;
