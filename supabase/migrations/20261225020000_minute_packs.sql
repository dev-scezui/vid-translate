-- Minute packs: prepaid minutes bought once, alongside the monthly plans.
-- A job uses the plan's minutes first and pack minutes for the rest. When the
-- plan's translations or minutes have run out, a job uses pack minutes only and
-- doesn't count as one of the month's translations. Pack minutes don't expire.
--
-- Safe to run before the new code is deployed: the old code keeps working.

-- What is for sale. Prices live in Stripe, like the plans'; a pack without a
-- stripe_price_id can't be bought.
create table if not exists public.packs (
  id              text primary key,
  name            text not null,
  minutes         integer not null check (minutes > 0),
  stripe_price_id text unique,
  sort            integer not null default 0
);
insert into public.packs (id, name, minutes, sort) values
  ('pack100', '100 minutes', 100, 0),
  ('pack300', '300 minutes', 300, 1)
on conflict (id) do nothing;

-- One row per paid checkout. pack_id is not a foreign key, so a pack can be
-- withdrawn from sale without touching what people already bought.
create table if not exists public.pack_purchases (
  id                bigint generated always as identity primary key,
  user_id           uuid not null references public.users (id) on delete cascade,
  pack_id           text not null,
  minutes           integer not null check (minutes > 0),
  minutes_refunded  numeric not null default 0 check (minutes_refunded >= 0 and minutes_refunded <= minutes),
  stripe_session_id text not null unique,
  created_at        timestamptz not null default now()
);
create index if not exists pack_purchases_user on public.pack_purchases (user_id);

alter table public.packs          enable row level security;
alter table public.pack_purchases enable row level security;

alter table public.jobs
  -- The part of duration_sec paid from packs.
  add column if not exists pack_seconds double precision not null default 0 check (pack_seconds >= 0),
  -- false: the plan had run out, so the job runs on pack minutes only.
  add column if not exists uses_plan boolean not null default true;
create index if not exists jobs_user_pack on public.jobs (user_id) where pack_seconds > 0;

-- Pack seconds a user has left, worked out from what they bought and used, so a
-- failed job gives its minutes back by itself. Negative after a refund of minutes
-- that were already used. p_except_job leaves one job out of the sum.
create or replace function public.pack_seconds_left(p_user_id uuid, p_except_job uuid default null)
returns double precision language sql stable as $$
  select coalesce((select sum(minutes - minutes_refunded) * 60 from public.pack_purchases where user_id = p_user_id), 0)::double precision
       - coalesce((select sum(pack_seconds) from public.jobs
                   where user_id = p_user_id and pack_seconds > 0 and status <> 'error' and id is distinct from p_except_job), 0)
$$;

-- reserve_job now falls back to pack minutes when the plan has run out, and
-- returns hasPack.
create or replace function public.reserve_job(p_user_id uuid, p_job_id uuid, p_input jsonb)
returns jsonb language plpgsql as $$
declare
  v_plan      public.plans;
  v_used      integer;
  v_seconds   double precision;
  v_uses_plan boolean;
  v_has_pack  boolean;
begin
  select p.* into v_plan
  from public.users u join public.plans p on p.id = u.plan
  where u.id = p_user_id
  for update of u;
  if not found then
    raise exception 'User not found' using errcode = 'PT404';
  end if;

  select count(*) filter (where uses_plan), coalesce(sum(duration_sec::double precision - pack_seconds), 0) into v_used, v_seconds
  from public.jobs
  where user_id = p_user_id and status <> 'error' and created_at >= public.month_start();

  v_uses_plan := v_used < v_plan.monthly_translations and v_seconds < v_plan.monthly_minutes * 60;
  v_has_pack  := public.pack_seconds_left(p_user_id) > 0;
  if not v_uses_plan and not v_has_pack then
    raise exception 'Monthly limit reached (% on the % plan). Upgrade, buy a minute pack or wait until %.',
      case when v_used >= v_plan.monthly_translations
           then v_plan.monthly_translations || ' translations'
           else v_plan.monthly_minutes || ' minutes of video' end,
      v_plan.name,
      to_char(public.month_start() + interval '1 month', 'YYYY-MM-DD')
      using errcode = 'PT402';
  end if;

  insert into public.jobs (id, user_id, input, uses_plan) values (p_job_id, p_user_id, p_input, v_uses_plan);

  return jsonb_build_object('planName', v_plan.name, 'maxVideoSec', v_plan.max_video_sec,
                            'historyDays', v_plan.history_days, 'hasPack', v_has_pack);
end
$$;

-- charge_minutes now takes what the plan can't cover from the user's packs.
create or replace function public.charge_minutes(p_job_id uuid, p_seconds double precision)
returns void language plpgsql as $$
declare
  v_job       public.jobs;
  v_plan      public.plans;
  v_seconds   double precision := greatest(0, p_seconds);
  v_plan_left double precision := 0;
  v_pack_left double precision;
  v_reset     timestamptz;
begin
  select * into v_job from public.jobs where id = p_job_id;
  if not found then
    raise exception 'Job not found' using errcode = 'PT404';
  end if;
  select p.* into v_plan
  from public.users u join public.plans p on p.id = u.plan
  where u.id = v_job.user_id
  for update of u;

  -- The month the job was started in, so one started just before midnight on the last day counts there.
  v_reset := (date_trunc('month', v_job.created_at at time zone 'utc') + interval '1 month') at time zone 'utc';
  if v_job.uses_plan then
    select greatest(0, v_plan.monthly_minutes * 60 - coalesce(sum(duration_sec::double precision - pack_seconds), 0)) into v_plan_left
    from public.jobs
    where user_id = v_job.user_id and id <> p_job_id and status <> 'error'
      and created_at >= public.month_start(v_job.created_at) and created_at < v_reset;
  end if;
  v_pack_left := greatest(0, public.pack_seconds_left(v_job.user_id, p_job_id));

  if v_seconds > v_plan_left + v_pack_left then
    raise exception 'This video is % min long, but you have % minutes left. Upgrade, buy a minute pack or wait until %.',
      ceil(v_seconds / 60), floor((v_plan_left + v_pack_left) / 60), to_char(v_reset at time zone 'utc', 'YYYY-MM-DD')
      using errcode = 'PT402';
  end if;

  update public.jobs
  set duration_sec = v_seconds, pack_seconds = greatest(0, v_seconds - v_plan_left), updated_at = now()
  where id = p_job_id;
end
$$;

-- get_usage now also reports packMinutes. `used` and minutesRemaining are about
-- the plan only, and there are no ads while pack minutes are left.
create or replace function public.get_usage(p_user_id uuid)
returns jsonb language sql stable as $$
  select jsonb_build_object(
    'plan',                p.id,
    'planName',            p.name,
    'maxVideoSec',         p.max_video_sec,
    'monthlyTranslations', p.monthly_translations,
    'monthlyMinutes',      p.monthly_minutes,
    'historyDays',         p.history_days,
    'showAds',             p.show_ads and k.seconds <= 0,
    'used',                coalesce(j.used, 0),
    'remaining',           greatest(0, p.monthly_translations - coalesce(j.used, 0)),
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
    select count(*) filter (where status <> 'error' and uses_plan)                              as used,
           sum(duration_sec::double precision - pack_seconds) filter (where status <> 'error')  as seconds,
           sum(duration_sec::double precision) filter (where status = 'done')                   as seconds_done
    from public.jobs
    where user_id = u.id and created_at >= public.month_start()
  ) j on true
  where u.id = p_user_id
$$;

revoke all on function public.pack_seconds_left(uuid, uuid) from public;
do $$ begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    revoke all on function public.pack_seconds_left(uuid, uuid) from anon, authenticated;
    grant execute on function public.pack_seconds_left(uuid, uuid) to service_role;
  end if;
end $$;
