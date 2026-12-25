-- Groq can translate too, not only transcribe (as the "whisper" provider).
-- Safe to run before the new code is deployed: nothing uses Groq until a model is chosen.

alter table public.models drop constraint if exists models_provider_for_task;
alter table public.models add constraint models_provider_for_task check (
  (task = 'translation'   and provider in ('claude', 'gemini', 'groq')) or
  (task = 'transcription' and provider in ('whisper', 'gemini')));

insert into public.models (task, provider, model, effort) values
  ('translation', 'groq', 'openai/gpt-oss-120b', null)
on conflict (task, provider, model) do nothing;
