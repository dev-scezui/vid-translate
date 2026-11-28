-- Ads on the free plan. plans.show_ads decides whether a plan's users see ads
-- (only when AdSense is set up in .env). Paid plans stay ad-free.

alter table public.plans add column if not exists show_ads boolean not null default false;
update public.plans set show_ads = true where id = 'free';

-- get_usage now also reports showAds.
create or replace function public.get_usage(p_user_id uuid)
returns jsonb language sql stable as $$
  select jsonb_build_object(
    'plan',                p.id,
    'planName',            p.name,
    'maxVideoSec',         p.max_video_sec,
    'monthlyTranslations', p.monthly_translations,
    'historyDays',         p.history_days,
    'showAds',             p.show_ads,
    'used',                coalesce(j.used, 0),
    'remaining',           greatest(0, p.monthly_translations - coalesce(j.used, 0)),
    'minutesProcessed',    round(coalesce(j.seconds, 0)::numeric / 60, 1),
    'resetsAt',            public.month_start() + interval '1 month',
    'subscription', case when u.stripe_subscription_id is null then null else jsonb_build_object(
        'status',            u.subscription_status,
        'currentPeriodEnd',  u.current_period_end,
        'cancelAtPeriodEnd', u.cancel_at_period_end) end
  )
  from public.users u
  join public.plans p on p.id = u.plan
  left join lateral (
    select count(*) filter (where status <> 'error')                   as used,
           sum(duration_sec) filter (where status = 'done')             as seconds
    from public.jobs
    where user_id = u.id and created_at >= public.month_start()
  ) j on true
  where u.id = p_user_id
$$;
