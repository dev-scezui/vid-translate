-- get_usage now also reports secondsRemaining and packSeconds: the same balances as
-- minutesRemaining and packMinutes, but to the second, so the page can show mm:ss.
--
-- Safe to run before or after the new code is deployed: until it has run, the page
-- works the seconds out from the rounded minutes.

create or replace function public.get_usage(p_user_id uuid)
returns jsonb language sql stable as $$
  select jsonb_build_object(
    'plan',                p.id,
    'planName',            p.name,
    'maxVideoSec',         p.max_video_sec,
    'monthlyMinutes',      p.monthly_minutes,
    'historyDays',         p.history_days,
    'showAds',             p.show_ads and k.seconds <= 0,
    'used',                coalesce(j.used, 0),
    'minutesProcessed',    round(coalesce(j.seconds_done, 0)::numeric / 60, 1),
    'minutesRemaining',    greatest(0, round(p.monthly_minutes - coalesce(j.seconds, 0)::numeric / 60, 1)),
    'packMinutes',         greatest(0, round(k.seconds::numeric / 60, 1)),
    'secondsRemaining',    greatest(0, floor(p.monthly_minutes * 60 - coalesce(j.seconds, 0))),
    'packSeconds',         greatest(0, floor(k.seconds)),
    'resetsAt',            public.month_start() + interval '1 month',
    'subscription', case when u.stripe_subscription_id is null then null else jsonb_build_object(
        'status',            u.subscription_status,
        'currentPeriodEnd',  u.current_period_end,
        'cancelAtPeriodEnd', u.cancel_at_period_end) end
  )
  from public.users u
  join public.plans p on p.id = u.plan
  cross join lateral (select public.pack_seconds_left(u.id) as seconds) k
  left join lateral (
    select count(*) filter (where status <> 'error')                                            as used,
           sum(duration_sec::double precision - pack_seconds) filter (where status <> 'error')  as seconds,
           sum(duration_sec::double precision) filter (where status = 'done')                   as seconds_done
    from public.jobs
    where user_id = u.id and created_at >= public.month_start()
  ) j on true
  where u.id = p_user_id
$$;
