-- Plans can now also limit minutes per day. The Free plan gets 5 minutes a day, up
-- to 30 a month, instead of 15 a month. Days, like months, are in UTC.
--
-- Run it before the new code is deployed: the new code reads daily_minutes. The old
-- code keeps working, but its page only shows the monthly balance.

alter table public.plans
  add column if not exists daily_minutes integer check (daily_minutes >= 0);
comment on column public.plans.daily_minutes is 'Minutes of video per UTC day, within monthly_minutes. Null: no daily limit.';
update public.plans set daily_minutes = 5, monthly_minutes = 30, max_video_sec = 300 where id = 'free';

create or replace function public.day_start(t timestamptz default now())
returns timestamptz language sql immutable as $$
  select date_trunc('day', t at time zone 'utc') at time zone 'utc'
$$;

-- reserve_job now also refuses when the day's minutes are used up.
create or replace function public.reserve_job(p_user_id uuid, p_job_id uuid, p_input jsonb)
returns jsonb language plpgsql as $$
declare
  c_max_unfinished constant integer := 10;
  v_plan     public.plans;
  v_seconds  double precision;
  v_today    double precision;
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

  select coalesce(sum(duration_sec::double precision - pack_seconds), 0),
         coalesce(sum(duration_sec::double precision - pack_seconds) filter (where created_at >= public.day_start()), 0)
    into v_seconds, v_today
  from public.jobs
  where user_id = p_user_id and status <> 'error' and created_at >= public.month_start();

  v_has_pack := public.pack_seconds_left(p_user_id) > 0;
  if v_seconds >= v_plan.monthly_minutes * 60 and not v_has_pack then
    raise exception 'Monthly limit reached (% minutes of video on the % plan). Upgrade, buy a minute pack or wait until %.',
      v_plan.monthly_minutes, v_plan.name,
      to_char(public.month_start() + interval '1 month', 'YYYY-MM-DD')
      using errcode = 'PT402';
  end if;
  -- Without a daily limit (null) this is never true.
  if v_today >= v_plan.daily_minutes * 60 and not v_has_pack then
    raise exception 'Daily limit reached (% minutes of video on the % plan). Upgrade, buy a minute pack or wait until midnight UTC.',
      v_plan.daily_minutes, v_plan.name
      using errcode = 'PT402';
  end if;

  -- uses_plan stays true: charge_minutes takes from the packs whatever the plan can't cover.
  insert into public.jobs (id, user_id, input) values (p_job_id, p_user_id, p_input);

  return jsonb_build_object('planName', v_plan.name, 'maxVideoSec', v_plan.max_video_sec,
                            'historyDays', v_plan.history_days, 'hasPack', v_has_pack);
end
$$;

-- charge_minutes now takes no more from the plan than the day has left. Packs cover
-- the rest, as they do when the month runs out.
create or replace function public.charge_minutes(p_job_id uuid, p_seconds double precision)
returns void language plpgsql as $$
declare
  v_job        public.jobs;
  v_plan       public.plans;
  v_seconds    double precision := greatest(0, p_seconds);
  v_month_left double precision := 0;
  v_day_left   double precision;
  v_plan_left  double precision;
  v_pack_left  double precision;
  v_day        timestamptz;
  v_reset      timestamptz;
begin
  select * into v_job from public.jobs where id = p_job_id;
  if not found then
    raise exception 'Job not found' using errcode = 'PT404';
  end if;
  select p.* into v_plan
  from public.users u join public.plans p on p.id = u.plan
  where u.id = v_job.user_id
  for update of u;

  -- The day and month the job was started in, so one started just before midnight counts there.
  v_day   := public.day_start(v_job.created_at);
  v_reset := (date_trunc('month', v_job.created_at at time zone 'utc') + interval '1 month') at time zone 'utc';
  if v_job.uses_plan then
    select greatest(0, v_plan.monthly_minutes * 60 - coalesce(sum(duration_sec::double precision - pack_seconds), 0)),
           v_plan.daily_minutes * 60 - coalesce(sum(duration_sec::double precision - pack_seconds)
             filter (where created_at >= v_day and created_at < v_day + interval '1 day'), 0)
      into v_month_left, v_day_left
    from public.jobs
    where user_id = v_job.user_id and id <> p_job_id and status <> 'error'
      and created_at >= public.month_start(v_job.created_at) and created_at < v_reset;
  end if;
  -- least() skips a null, so without a daily limit only the month counts.
  v_plan_left := greatest(0, least(v_month_left, v_day_left));
  v_pack_left := greatest(0, public.pack_seconds_left(v_job.user_id, p_job_id));

  -- Waiting for tomorrow only helps when the month has enough left.
  if v_seconds > v_month_left + v_pack_left then
    raise exception 'This video is % min long, but you have % minutes left. Upgrade, buy a minute pack or wait until %.',
      ceil(v_seconds / 60), floor((v_month_left + v_pack_left) / 60), to_char(v_reset at time zone 'utc', 'YYYY-MM-DD')
      using errcode = 'PT402';
  end if;
  if v_seconds > v_plan_left + v_pack_left then
    raise exception 'This video is % min long, but you have % minutes left today. Upgrade, buy a minute pack or wait until midnight UTC.',
      ceil(v_seconds / 60), floor((v_plan_left + v_pack_left) / 60)
      using errcode = 'PT402';
  end if;

  update public.jobs
  set duration_sec = v_seconds, pack_seconds = greatest(0, v_seconds - v_plan_left), updated_at = now()
  where id = p_job_id;
end
$$;

-- get_usage now also reports dailyMinutes, secondsRemainingToday (never more than the
-- month has left) and dayResetsAt. All three are null on plans without a daily limit.
create or replace function public.get_usage(p_user_id uuid)
returns jsonb language sql stable as $$
  select jsonb_build_object(
    'plan',                  p.id,
    'planName',              p.name,
    'maxVideoSec',           p.max_video_sec,
    'dailyMinutes',          p.daily_minutes,
    'monthlyMinutes',        p.monthly_minutes,
    'historyDays',           p.history_days,
    'showAds',               p.show_ads and k.seconds <= 0,
    'used',                  coalesce(j.used, 0),
    'minutesProcessed',      round(coalesce(j.seconds_done, 0)::numeric / 60, 1),
    'minutesRemaining',      greatest(0, round(p.monthly_minutes - coalesce(j.seconds, 0)::numeric / 60, 1)),
    'packMinutes',           greatest(0, round(k.seconds::numeric / 60, 1)),
    'secondsRemaining',      greatest(0, floor(p.monthly_minutes * 60 - coalesce(j.seconds, 0))),
    'secondsRemainingToday', case when p.daily_minutes is not null then
        greatest(0, floor(least(p.daily_minutes * 60 - coalesce(j.seconds_today, 0), p.monthly_minutes * 60 - coalesce(j.seconds, 0)))) end,
    'packSeconds',           greatest(0, floor(k.seconds)),
    'resetsAt',              public.month_start() + interval '1 month',
    'dayResetsAt',           case when p.daily_minutes is not null then public.day_start() + interval '1 day' end,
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
           sum(duration_sec::double precision - pack_seconds)
             filter (where status <> 'error' and created_at >= public.day_start())              as seconds_today,
           sum(duration_sec::double precision) filter (where status = 'done')                   as seconds_done
    from public.jobs
    where user_id = u.id and created_at >= public.month_start()
  ) j on true
  where u.id = p_user_id
$$;
