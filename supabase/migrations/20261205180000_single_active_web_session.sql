-- Server-only one-browser-session contract. This migration is deliberately not
-- applied to production until the isolated concurrency tests and rollout are approved.
create table if not exists public.account_active_sessions (
  user_id uuid primary key references auth.users(id) on delete cascade,
  session_token uuid not null check (
    session_token <> '00000000-0000-0000-0000-000000000000'::uuid
  ),
  activated_at timestamptz not null default now()
);

alter table public.account_active_sessions enable row level security;
alter table public.account_active_sessions force row level security;
revoke all on table public.account_active_sessions from public, anon, authenticated;
grant select, insert, update, delete on table public.account_active_sessions to service_role;

create or replace function public.claim_account_active_session(
  p_user_id uuid,
  p_session_token uuid
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_previous uuid;
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'Service role required' using errcode = '42501';
  end if;
  if p_user_id is null or p_session_token is null or
     p_session_token = '00000000-0000-0000-0000-000000000000'::uuid then
    raise exception 'Invalid active-session identity' using errcode = '22023';
  end if;

  -- Serialize first claims too: SELECT FOR UPDATE cannot lock a row that
  -- does not exist yet, while the advisory lock is scoped to this user.
  perform pg_advisory_xact_lock(hashtextextended(p_user_id::text, 0));

  select session_token into v_previous
  from public.account_active_sessions
  where user_id = p_user_id
  for update;

  insert into public.account_active_sessions(user_id, session_token, activated_at)
  values (p_user_id, p_session_token, now())
  on conflict (user_id) do update
    set session_token = excluded.session_token,
        activated_at = excluded.activated_at
    where public.account_active_sessions.session_token is distinct from excluded.session_token;

  return jsonb_build_object(
    'active', true,
    'replaced', (v_previous is not null and v_previous <> p_session_token)
  );
end;
$$;

create or replace function public.is_account_active_session(
  p_user_id uuid,
  p_session_token uuid
) returns boolean
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'Service role required' using errcode = '42501';
  end if;
  if p_user_id is null or p_session_token is null then return false; end if;
  return exists (
    select 1 from public.account_active_sessions
    where user_id = p_user_id and session_token = p_session_token
  );
end;
$$;

create or replace function public.close_account_active_session(
  p_user_id uuid,
  p_session_token uuid
) returns boolean
language plpgsql
security definer
set search_path = ''
as $$
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'Service role required' using errcode = '42501';
  end if;
  if p_user_id is null or p_session_token is null then return false; end if;
  delete from public.account_active_sessions
  where user_id = p_user_id and session_token = p_session_token;
  return found;
end;
$$;

revoke all on function public.claim_account_active_session(uuid, uuid) from public, anon, authenticated;
revoke all on function public.is_account_active_session(uuid, uuid) from public, anon, authenticated;
revoke all on function public.close_account_active_session(uuid, uuid) from public, anon, authenticated;
grant execute on function public.claim_account_active_session(uuid, uuid) to service_role;
grant execute on function public.is_account_active_session(uuid, uuid) to service_role;
grant execute on function public.close_account_active_session(uuid, uuid) to service_role;
