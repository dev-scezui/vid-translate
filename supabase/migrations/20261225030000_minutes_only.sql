-- Plans are now limited by minutes of video only, not by a number of
-- translations. API costs follow the minutes, and one limit is easier to follow.
--
-- Safe to run before the new code is deployed: jobs keep working, but until then
-- the old page shows "undefined" where the number of translations was.

-- Not read any more. Kept because the old code still selects it.
alter table public.plans alter column monthly_translations set default 0;
comment on column public.plans.monthly_translations is 'Unused: plans are limited by monthly_minutes.';

-- reserve_job now only looks at minutes. They are charged once a job runs and its
-- video's length is known, so a cap on unfinished jobs keeps one user from filling
-- the queue in the meantime.
create or replace function public.reserve_job(p_user_id uuid, p_job_id uuid, p_input jsonb)
returns jsonb language plpgsql as $$
declare
  c_max_unfinished constant integer := 10;
  v_plan     public.plans;
  v_seconds  double precision;
  v_has_pack boolean;
begin
  select p.* into v_plan
  from public.users u join public.plans p on p.id = u.plan
  where u.id = p_user_id
  for update of u;
  if not found then
    raise exception 'User not found' using errcode = 'PT404';
  end if;

  if (select count(*) from public.jobs where user_id = p_user_id and status not in ('done', 'error')) >= c_max_unfinished then
    raise exception 'You already have % translations in progress. Wait for one to finish.', c_max_unfinished using errcode = 'PT429';
  end if;

  select coalesce(sum(duration_sec::double precision - pack_seconds), 0) into v_seconds
  from public.jobs
  where user_id = p_user_id and status <> 'error' and created_at >= public.month_start();

  v_has_pack := public.pack_seconds_left(p_user_id) > 0;
  if v_seconds >= v_plan.monthly_minutes * 60 and not v_has_pack then
    raise exception 'Monthly limit reached (% minutes of video on the % plan). Upgrade, buy a minute pack or wait until %.',
      v_plan.monthly_minutes, v_plan.name,
      to_char(public.month_start() + interval '1 month', 'YYYY-MM-DD')
      using errcode = 'PT402';
  end if;

  -- uses_plan stays true: charge_minutes takes from the packs whatever the plan can't cover.
  insert into public.jobs (id, user_id, input) values (p_job_id, p_user_id, p_input);

  return jsonb_build_object('planName', v_plan.name, 'maxVideoSec', v_plan.max_video_sec,
                            'historyDays', v_plan.history_days, 'hasPack', v_has_pack);
end
$$;

-- get_usage no longer reports monthlyTranslations and remaining. `used` is the
-- number of translations this month, for information only.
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
