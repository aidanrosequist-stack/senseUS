-- senseUS: real push notifications via Web Push
--
-- Aidan (2026-12-14): push notifications are key to the app's success.
-- The installable site (and Chrome on Android generally) can receive
-- standard Web Push now, without an app store. iPhone: once the site is
-- added to the Home Screen (iOS 16.4+).
--
--   1. push_subscriptions: one row per device that turned push on. Holds
--      the push service's address for that browser plus its two public
--      encryption keys (all three come from the browser; none is a
--      secret of ours). Readable only by its owner; written only through
--      save_push_subscription / remove_push_subscription. Deleted with the
--      profile.
--   2. notifications.push_sent_at: null = not yet considered for push.
--      Existing rows are marked as already handled, so turning this on
--      doesn't send anyone a backlog.
--   3. claim_pending_pushes(limit): for the send-push edge function.
--      Marks pending notifications as handled and returns the ones the
--      recipient's settings allow (notification_preferences, migration
--      075 + later columns). Anything older than a day is dropped rather
--      than delivered late. Types without a setting here are never pushed.
--   4. Delivery: a statement-level trigger on notifications pokes
--      send-push right after new notifications are written (pg_net
--      sends after commit), and a cron job every 5 minutes catches
--      anything a poke missed. A failed poke never blocks the insert.
--
-- In-app notifications are unchanged; the settings only affect push.

-- ---- 1. Devices ----
create table if not exists public.push_subscriptions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.profiles(id) on delete cascade,
  endpoint text not null unique
    check (endpoint ~ '^https://' and length(endpoint) <= 1000),
  p256dh text not null check (p256dh ~ '^[A-Za-z0-9_-]{80,100}$'),
  auth text not null check (auth ~ '^[A-Za-z0-9_-]{16,32}$'),
  created_at timestamptz not null default now(),
  last_success_at timestamptz,
  failure_count integer not null default 0
);

create index if not exists push_subscriptions_user_id_idx on public.push_subscriptions (user_id);

alter table public.push_subscriptions enable row level security;

-- Read your own devices; all writes go through the two functions below.
grant select on public.push_subscriptions to authenticated;
revoke insert, update, delete on public.push_subscriptions from anon, authenticated;
revoke all on public.push_subscriptions from anon;

DROP POLICY IF EXISTS "Users can view own push subscriptions" ON public.push_subscriptions;
CREATE POLICY "Users can view own push subscriptions"
  ON public.push_subscriptions FOR SELECT
  TO authenticated
  USING ((SELECT auth.uid()) = user_id);

-- A device's subscription belongs to whoever turned push on there most
-- recently (e.g. a shared phone, signed out and in as someone else).
CREATE OR REPLACE FUNCTION public.save_push_subscription(p_endpoint text, p_p256dh text, p_auth text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_uid uuid := auth.uid();
begin
  if v_uid is null then
    raise exception 'Unauthorized.';
  end if;
  if (select count(*) from public.push_subscriptions where user_id = v_uid) >= 20
     and not exists (select 1 from public.push_subscriptions where endpoint = p_endpoint and user_id = v_uid) then
    raise exception 'Too many devices have notifications turned on. Turn them off on a device you no longer use.';
  end if;

  insert into public.push_subscriptions (user_id, endpoint, p256dh, auth)
  values (v_uid, p_endpoint, p_p256dh, p_auth)
  on conflict (endpoint) do update
    set user_id = excluded.user_id,
        p256dh = excluded.p256dh,
        auth = excluded.auth,
        failure_count = 0,
        created_at = case when push_subscriptions.user_id = excluded.user_id
                          then push_subscriptions.created_at else now() end;
end;
$function$;

CREATE OR REPLACE FUNCTION public.remove_push_subscription(p_endpoint text)
 RETURNS void
 LANGUAGE sql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  delete from public.push_subscriptions
  where endpoint = p_endpoint and user_id = auth.uid();
$function$;

REVOKE EXECUTE ON FUNCTION public.save_push_subscription(text, text, text) FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.remove_push_subscription(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.save_push_subscription(text, text, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.remove_push_subscription(text) TO authenticated;

INSERT INTO public.intentionally_public_functions (function_name, note) VALUES
  ('save_push_subscription', 'Client RPC (Notification settings) -- stores the caller''s own device push subscription via auth.uid(); 20-device cap.'),
  ('remove_push_subscription', 'Client RPC (Notification settings) -- deletes the caller''s own subscription for one device via auth.uid().')
ON CONFLICT (function_name) DO UPDATE SET note = EXCLUDED.note;

-- ---- 2. Which notifications have been considered for push ----
alter table public.notifications add column if not exists push_sent_at timestamptz;
update public.notifications set push_sent_at = created_at where push_sent_at is null;
create index if not exists notifications_push_pending_idx
  on public.notifications (created_at) where push_sent_at is null;

-- ---- 3. Hand pending notifications to send-push ----
CREATE OR REPLACE FUNCTION public.claim_pending_pushes(p_limit integer DEFAULT 200)
 RETURNS TABLE(id uuid, user_id uuid, type text, priority text, title text, body text, action_url text)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
begin
  return query
  with claimed as (
    update public.notifications n
    set push_sent_at = now()
    where n.id in (
      select n2.id from public.notifications n2
      where n2.push_sent_at is null
      order by n2.created_at
      limit least(greatest(coalesce(p_limit, 200), 1), 1000)
      for update skip locked
    )
    returning n.id, n.user_id, n.type, n.priority, n.title, n.body, n.action_url, n.created_at
  )
  select c.id, c.user_id, c.type, c.priority, c.title, c.body, c.action_url
  from claimed c
  left join public.notification_preferences np on np.user_id = c.user_id
  where c.created_at > now() - interval '1 day'
    and exists (select 1 from public.push_subscriptions s where s.user_id = c.user_id)
    and case c.type
          when 'badge_earned'        then coalesce(np.push_badge_earned, true)
          when 'comparison_accepted' then coalesce(np.push_comparison_accepted, true)
          when 'comment_awarded'     then coalesce(np.push_comment_award, true)
          when 'party_joined'        then coalesce(np.push_party_activity, true)
          when 'party_completed'     then coalesce(np.push_party_activity, true)
          when 'breaking_question'   then coalesce(np.push_breaking_news, true)
          when 'admin_broadcast'     then coalesce(np.push_breaking_news, true)
          else false
        end;
end;
$function$;

REVOKE EXECUTE ON FUNCTION public.claim_pending_pushes(integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_pending_pushes(integer) TO service_role;

-- ---- 4. Delivery ----
CREATE OR REPLACE FUNCTION public.poke_send_push()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
begin
  begin
    perform net.http_post(
      url := 'https://gckjlshfesyxualwxurj.supabase.co/functions/v1/send-push',
      headers := jsonb_build_object(
        'Authorization', 'Bearer ' || (select decrypted_secret from vault.decrypted_secrets where name = 'service_role_key'),
        'Content-Type', 'application/json'
      ),
      body := '{}'::jsonb,
      timeout_milliseconds := 30000
    );
  exception when others then
    -- Never block a notification because the poke failed; the 5-minute
    -- cron job below picks it up.
    null;
  end;
  return null;
end;
$function$;

REVOKE EXECUTE ON FUNCTION public.poke_send_push() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS notifications_poke_send_push ON public.notifications;
CREATE TRIGGER notifications_poke_send_push
  AFTER INSERT ON public.notifications
  FOR EACH STATEMENT EXECUTE FUNCTION public.poke_send_push();

select cron.schedule(
  'send-push-backstop',
  '*/5 * * * *',
  $cmd$select net.http_post(
    url := 'https://gckjlshfesyxualwxurj.supabase.co/functions/v1/send-push',
    headers := jsonb_build_object(
      'Authorization', 'Bearer ' || (select decrypted_secret from vault.decrypted_secrets where name = 'service_role_key'),
      'Content-Type', 'application/json'
    ),
    body := '{}'::jsonb,
    timeout_milliseconds := 30000
  );$cmd$
);

-- ---- 5. Monitoring ----
-- check_function_heartbeats (latest: 078) gains send-push. It runs at
-- least every 5 minutes via the cron job above, so 30 quiet minutes means
-- it's failing (e.g. VAPID secrets missing).
create or replace function public.check_function_heartbeats()
returns void
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  expected record;
  last_success timestamptz;
  hours_since numeric;
  already_alerted boolean;
begin
  for expected in
    select * from (values
      ('archive_due_questions',           interval '26 hours'),
      ('calculate_badges',                interval '26 hours'),
      ('calculate-integrity',             interval '26 hours'),
      ('calculate-resonance',             interval '26 hours'),
      ('check_pending_alert_emails',      interval '20 minutes'),
      ('check_policy_drift',              interval '8 days'),
      ('check_supply_health',             interval '8 days'),
      ('detect-fraud-signals',            interval '26 hours'),
      ('process-account-deletions',       interval '26 hours'),
      ('process-pending-exports',         interval '45 minutes'),
      ('refresh_transparency_stats',      interval '26 hours'),
      ('reset_expired_streaks',           interval '26 hours'),
      ('send-push',                       interval '30 minutes'),
      ('send-daily-report',               interval '26 hours'),
      ('send-weekly-report',              interval '8 days'),
      ('take_question_snapshots',         interval '26 hours'),
      ('run_integrity_checks',            interval '8 days'),
      ('run_security_checks',             interval '8 days')
    ) as t(function_name, max_staleness)
  loop
    select h.last_success_at into last_success
    from public.function_heartbeats h
    where h.function_name = expected.function_name;

    if last_success is null or last_success < now() - expected.max_staleness then
      hours_since := case when last_success is null then null
                          else round(extract(epoch from (now() - last_success)) / 3600, 1) end;

      select exists(
        select 1 from public.anomaly_log
        where alert_type = 'function_heartbeat_stale'
        and details->>'function' = expected.function_name
        and triggered_at > now() - interval '24 hours'
      ) into already_alerted;

      if not already_alerted then
        perform call_alert_function(
          'function_heartbeat_stale',
          'critical',
          case when last_success is null
            then format('%s has never reported a successful run.', expected.function_name)
            else format('%s has not reported a successful run in %s hours (expected at least every %s).', expected.function_name, hours_since, expected.max_staleness)
          end,
          jsonb_build_object(
            'function', expected.function_name,
            'last_success_at', last_success,
            'hours_since_last_success', hours_since,
            'expected_within', expected.max_staleness::text
          )
        );
      end if;
    end if;

    last_success := null;
  end loop;
end;
$function$;
