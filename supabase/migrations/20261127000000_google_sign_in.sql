-- Accounts come from Google sign-in (Supabase Auth). API keys and open signup are gone.
-- Existing users keep their row (plan, usage, history, Stripe customer): the first
-- Google sign-in with the same email takes it over.

-- "set null", not "cascade": deleting an auth user keeps the row, so signing in
-- again doesn't start a fresh monthly quota.
alter table public.users
  add column if not exists auth_user_id uuid unique references auth.users (id) on delete set null;

drop function if exists public.create_user(text, text, inet, integer);
drop index if exists public.users_signup_ip_created;
alter table public.users
  drop column if exists api_key_hash,
  drop column if exists signup_ip;

-- The account for a signed-in Google user, created on first use.
-- p_email must be an address Google has verified: it decides which existing row is claimed.
create or replace function public.sign_in_user(p_auth_user_id uuid, p_email text)
returns public.users language plpgsql as $$
declare
  v_user  public.users;
  v_email text := lower(p_email);
begin
  select * into v_user from public.users where auth_user_id = p_auth_user_id;
  if found then
    -- Follow an email change, unless another row already has the new address.
    if v_user.email <> v_email and not exists (select 1 from public.users where email = v_email) then
      update public.users set email = v_email where id = v_user.id returning * into v_user;
    end if;
    return v_user;
  end if;

  -- Does nothing if the email has a row, or a concurrent request just created it.
  insert into public.users (email, auth_user_id) values (v_email, p_auth_user_id)
  on conflict do nothing;
  -- Claim a row that has no sign-in yet.
  update public.users set auth_user_id = p_auth_user_id
  where email = v_email and auth_user_id is null;

  select * into v_user from public.users where auth_user_id = p_auth_user_id;
  if not found then
    raise exception 'This email already belongs to another account' using errcode = 'PT409';
  end if;
  return v_user;
end
$$;

revoke all on function public.sign_in_user(uuid, text) from public;
do $$ begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    revoke all on function public.sign_in_user(uuid, text) from anon, authenticated;
    grant execute on function public.sign_in_user(uuid, text) to service_role;
  end if;
end $$;
