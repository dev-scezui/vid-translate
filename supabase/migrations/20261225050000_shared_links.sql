-- Links that let anyone watch a video with its translated subtitles (/w/<id>).
-- Works on every plan. A row exists only if the user pressed Share, and goes away
-- when they stop sharing or it expires (see src/share.js).
--
-- Safe to run before the new code is deployed: the old code ignores this table.

create table if not exists public.shared_links (
  id              text primary key, -- random, and all it takes to open the page
  job_id          uuid not null unique references public.jobs (id) on delete cascade,
  user_id         uuid not null references public.users (id) on delete cascade,
  source_language text,
  target_language text not null,
  segments        jsonb not null,
  created_at      timestamptz not null default now(),
  expires_at      timestamptz not null
);
create index if not exists shared_links_user_created on public.shared_links (user_id, created_at desc);
create index if not exists shared_links_expires on public.shared_links (expires_at);
alter table public.shared_links enable row level security;
