-- Cloud save for "Dansk för svenskar" (ADR-004; docs/plans/active/cloud-sync-login.md).
-- One row per user: the synced part of the progress blob as jsonb, plus a
-- revision number the browser uses as an optimistic lock.
-- Run ONCE in the Supabase dashboard: SQL editor -> paste -> Run.
--
-- How the site calls it (src/lib/supabase-remote.ts):
--   first save  insert (user_id = own id, data, rev = 1); a duplicate key
--               means another device inserted first -> the browser re-pulls
--   later saves update set data, rev = rev + 1
--               where user_id = own id and rev = <the rev it last read>
--   account     rpc('delete_my_account')

create table public.progress (
  user_id    uuid primary key default auth.uid()
             references auth.users (id) on delete cascade,
  data       jsonb not null,
  rev        integer not null default 1,
  updated_at timestamptz not null default now(),
  -- One account cannot fill the database; a real heavy user is ~0.5 MB.
  constraint progress_size check (octet_length(data::text) <= 6000000)
);

alter table public.progress enable row level security;

-- Explicit grants: do not rely on the project's default table exposure.
-- No delete grant: rows go only with the account (cascade below).
revoke all on public.progress from anon, authenticated;
grant select, insert, update on public.progress to authenticated;

create policy "read own"   on public.progress for select to authenticated
  using ((select auth.uid()) = user_id);
create policy "insert own" on public.progress for insert to authenticated
  with check ((select auth.uid()) = user_id);
create policy "update own" on public.progress for update to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);

create function public.touch_progress() returns trigger
language plpgsql set search_path = '' as $$
begin
  new.updated_at = now();
  return new;
end $$;
create trigger progress_touch before update on public.progress
  for each row execute function public.touch_progress();

-- "Delete my account": removes the auth user; the row goes with it (cascade).
create function public.delete_my_account() returns void
language sql security definer set search_path = '' as $$
  delete from auth.users where id = (select auth.uid());
$$;
revoke execute on function public.delete_my_account() from public, anon;
grant  execute on function public.delete_my_account() to authenticated;
