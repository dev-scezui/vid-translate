-- Monthly minutes per plan. API costs grow with the length of the videos, not
-- their number, so each plan now caps both. A job counts its video's full
-- length, also when it only translates an earlier transcript into another
-- language. As with translations, a job that fails is refunded.
--
-- Safe to run before the new code is deployed: the old code keeps working.

-- A plan added without a value gets the Free allowance rather than no limit.
alter table public.plans
  add column if not exists monthly_minutes integer not null default 15 check (monthly_minutes >= 0);
update public.plans set monthly_minutes = 15   where id = 'free';
update public.plans set monthly_minutes = 300  where id = 'pro';
update public.plans set monthly_minutes = 1200 where id = 'business';
update public.plans set monthly_translations = 500 where id = 'business' and monthly_translations = 2000;

-- reserve_job now also refuses when no minutes are left. The video's length
-- isn't known yet at this point; charge_minutes checks it once it is.
create or replace function public.reserve_job(p_user_id uuid, p_job_id uuid, p_input jsonb)
returns jsonb language plpgsql as $$
declare
  v_plan    public.plans;
  v_used    integer;
  v_seconds double precision;
begin
  select p.* into v_plan
  from public.users u join public.plans p on p.id = u.plan
  where u.id = p_user_id
  for update of u;
  if not found then
    raise exception 'User not found' using errcode = 'PT404';
  end if;

  select count(*), coalesce(sum(duration_sec::double precision), 0) into v_used, v_seconds
  from public.jobs
  where user_id = p_user_id and status <> 'error' and created_at >= public.month_start();

  if v_used >= v_plan.monthly_translations then
    raise exception 'Monthly limit reached (% translations on the % plan). Upgrade or wait until %.',
      v_plan.monthly_translations, v_plan.name,
      to_char(public.month_start() + interval '1 month', 'YYYY-MM-DD')
      using errcode = 'PT402';
  end if;
  if v_seconds >= v_plan.monthly_minutes * 60 then
    raise exception 'Monthly limit reached (% minutes of video on the % plan). Upgrade or wait until %.',
      v_plan.monthly_minutes, v_plan.name,
      to_char(public.month_start() + interval '1 month', 'YYYY-MM-DD')
      using errcode = 'PT402';
  end if;

  insert into public.jobs (id, user_id, input) values (p_job_id, p_user_id, p_input);

  return jsonb_build_object('planName', v_plan.name, 'maxVideoSec', v_plan.max_video_sec, 'historyDays', v_plan.history_days);
end
$$;

-- Atomically check that a job's video fits in the minutes left, and record its
-- length so it counts. Locks the user row like reserve_job, so jobs running at
-- the same time can't both take the last minutes. Safe to repeat for one job.
create or replace function public.charge_minutes(p_job_id uuid, p_seconds double precision)
returns void language plpgsql as $$
declare
  v_user_id uuid;
  v_created timestamptz;
  v_plan    public.plans;
  v_left    double precision;
  v_reset   timestamptz;
begin
  select user_id, created_at into v_user_id, v_created from public.jobs where id = p_job_id;
  if not found then
    raise exception 'Job not found' using errcode = 'PT404';
  end if;
  select p.* into v_plan
  from public.users u join public.plans p on p.id = u.plan
  where u.id = v_user_id
  for update of u;

  -- The month the job was started in, so one started just before midnight on the last day counts there.
  v_reset := (date_trunc('month', v_created at time zone 'utc') + interval '1 month') at time zone 'utc';
  select v_plan.monthly_minutes * 60 - coalesce(sum(duration_sec::double precision), 0) into v_left
  from public.jobs
  where user_id = v_user_id and id <> p_job_id and status <> 'error'
    and created_at >= public.month_start(v_created) and created_at < v_reset;

  if p_seconds > v_left then
    raise exception 'This video is % min long, but you have % of % minutes left this month on the % plan. Upgrade or wait until %.',
      ceil(p_seconds / 60), greatest(0, floor(v_left / 60)), v_plan.monthly_minutes, v_plan.name,
      to_char(v_reset at time zone 'utc', 'YYYY-MM-DD')
      using errcode = 'PT402';
  end if;

  update public.jobs set duration_sec = greatest(0, p_seconds), updated_at = now() where id = p_job_id;
end
$$;

-- get_usage now also reports monthlyMinutes and minutesRemaining. Running jobs
-- count toward minutesRemaining; minutesProcessed is still finished jobs only.
create or replace function public.get_usage(p_user_id uuid)
returns jsonb language sql stable as $$
  select jsonb_build_object(
    'plan',                p.id,
    'planName',            p.name,
    'maxVideoSec',         p.max_video_sec,
    'monthlyTranslations', p.monthly_translations,
    'monthlyMinutes',      p.monthly_minutes,
    'historyDays',         p.history_days,
    'showAds',             p.show_ads,
    'used',                coalesce(j.used, 0),
    'remaining',           greatest(0, p.monthly_translations - coalesce(j.used, 0)),
    'minutesProcessed',    round(coalesce(j.seconds_done, 0)::numeric / 60, 1),
    'minutesRemaining',    greatest(0, round(p.monthly_minutes - coalesce(j.seconds, 0)::numeric / 60, 1)),
    'resetsAt',            public.month_start() + interval '1 month',
    'subscription', case when u.stripe_subscription_id is null then null else jsonb_build_object(
        'status',            u.subscription_status,
        'currentPeriodEnd',  u.current_period_end,
        'cancelAtPeriodEnd', u.cancel_at_period_end) end
  )
  from public.users u
  join public.plans p on p.id = u.plan
  left join lateral (
    select count(*) filter (where status <> 'error')                                as used,
           sum(duration_sec::double precision) filter (where status <> 'error')     as seconds,
           sum(duration_sec::double precision) filter (where status = 'done')       as seconds_done
    from public.jobs
    where user_id = u.id and created_at >= public.month_start()
  ) j on true
  where u.id = p_user_id
$$;

revoke all on function public.charge_minutes(uuid, double precision) from public;
do $$ begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    revoke all on function public.charge_minutes(uuid, double precision) from anon, authenticated;
    grant execute on function public.charge_minutes(uuid, double precision) to service_role;
  end if;
end $$;
