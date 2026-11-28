-- The models the app can use, managed in the admin dashboard instead of .env.
-- One row per model; at most one per task is active (the one jobs use). Until a
-- task has an active row, the server falls back to its .env settings.

create table if not exists public.models (
  id         bigint generated always as identity primary key,
  task       text not null check (task in ('translation', 'transcription')),
  provider   text not null,
  model      text not null check (model ~ '^[A-Za-z0-9._:/@-]{1,120}$'),
  -- Reasoning effort for translation models, e.g. 'low'. null = the model's default.
  effort     text check (effort ~ '^[a-z]{1,16}$'),
  active     boolean not null default false,
  created_at timestamptz not null default now(),
  constraint models_provider_for_task check (
    (task = 'translation'   and provider in ('claude', 'gemini')) or
    (task = 'transcription' and provider in ('whisper', 'gemini'))),
  constraint models_effort_translation_only check (effort is null or task = 'translation'),
  unique (task, provider, model)
);
create unique index if not exists models_one_active_per_task on public.models (task) where active;

alter table public.models enable row level security;

-- The models the app has used so far. None is active, so nothing changes until one is chosen.
insert into public.models (task, provider, model, effort) values
  ('translation',   'claude',  'claude-opus-5-5',        'medium'),
  ('translation',   'gemini',  'gemini-3.8-flash',       null),
  ('translation',   'gemini',  'gemini-3.5-flash-lite',  null),
  ('transcription', 'whisper', 'whisper-large-v3-turbo', null),
  ('transcription', 'gemini',  'gemini-3.5-transcribe',  null)
on conflict (task, provider, model) do nothing;

-- Make one model the active one for its task.
create or replace function public.activate_model(p_id bigint)
returns public.models language plpgsql as $$
declare
  v_model public.models;
begin
  select * into v_model from public.models where id = p_id;
  if not found then
    raise exception 'Model not found' using errcode = 'PT404';
  end if;
  -- One switch per task at a time, so two concurrent switches can't collide on the unique index.
  perform pg_advisory_xact_lock(hashtext('activate_model:' || v_model.task));
  update public.models set active = false where task = v_model.task and active and id <> p_id;
  update public.models set active = true where id = p_id returning * into v_model;
  return v_model;
end
$$;

revoke all on function public.activate_model(bigint) from public;
do $$ begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    revoke all on function public.activate_model(bigint) from anon, authenticated;
    grant execute on function public.activate_model(bigint) to service_role;
  end if;
end $$;
