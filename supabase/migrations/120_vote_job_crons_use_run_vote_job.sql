-- senseUS: point the remaining nightly/weekly vote jobs at run-vote-job
-- (step 4a of the vote pseudonymization plan, with migration 119)
--
-- Four scheduled jobs call their SQL function directly, which since 119
-- means they run in the old user_id mode (no key list):
--   calculate_badges, reset_expired_streaks  (scheduled outside the
--     migrations, so matched by what they call, not by name)
--   check_supply_health      (weekly-supply-health-check, 078)
--   run_integrity_checks     (weekly-integrity-check, 013)
-- This keeps each job's name and schedule and replaces only its command
-- with a call to the run-vote-job edge function, which fetches the key
-- list first. Jobs that already go through an edge function are left
-- alone. Safe to re-run: a second run finds nothing left to change.
--
-- Deploy run-vote-job BEFORE pushing this, or these jobs will call a
-- function that doesn't exist yet.

do $$
declare
  r record;
  fn text;
  changed int := 0;
begin
  for r in
    select jobid, jobname, schedule, command
    from cron.job
    where command ~ '\m(calculate_badges|reset_expired_streaks|check_supply_health|run_integrity_checks)\s*\('
      and command !~ 'net\.http_post'
    order by jobname
  loop
    fn := substring(r.command from '\m(calculate_badges|reset_expired_streaks|check_supply_health|run_integrity_checks)\s*\(');

    perform cron.schedule(
      r.jobname,
      r.schedule,
      format(
        $cmd$select net.http_post(
    url := 'https://gckjlshfesyxualwxurj.supabase.co/functions/v1/run-vote-job?job=%s',
    headers := jsonb_build_object(
      'Authorization', 'Bearer ' || (select decrypted_secret from vault.decrypted_secrets where name = 'service_role_key'),
      'Content-Type', 'application/json'
    ),
    body := '{}'::jsonb,
    timeout_milliseconds := 60000
  );$cmd$,
        fn
      )
    );

    raise notice 'Repointed cron job "%" (%): % -> run-vote-job?job=%', r.jobname, r.schedule, left(regexp_replace(r.command, '\s+', ' ', 'g'), 80), fn;
    changed := changed + 1;
  end loop;

  raise notice 'Repointed % cron job(s).', changed;
end
$$;
