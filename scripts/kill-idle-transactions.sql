-- Script to identify and kill idle transactions blocking bookings updates
-- Run this in psql when cancellation/refund operations are timing out

-- 1. First, identify idle transactions older than 5 seconds
SELECT 
  pid,
  usename,
  state,
  xact_start,
  query_start,
  now() - xact_start AS xact_age,
  now() - query_start AS query_age,
  left(query, 100) AS query_preview
FROM pg_stat_activity
WHERE state = 'idle in transaction'
  AND xact_start < now() - interval '5 seconds'
ORDER BY xact_start;

-- 2. Find transactions blocking bookings updates
SELECT
  blocked.pid AS blocked_pid,
  blocked.usename AS blocked_user,
  blocked.query AS blocked_query,
  blocking.pid AS blocking_pid,
  blocking.usename AS blocking_user,
  blocking.state AS blocking_state,
  blocking.xact_start AS blocking_xact_start,
  now() - blocking.xact_start AS blocking_xact_age,
  blocking.query AS blocking_query
FROM pg_stat_activity blocked
JOIN pg_locks blocked_locks ON blocked.pid = blocked_locks.pid
JOIN pg_locks blocking_locks 
  ON blocking_locks.locktype = blocked_locks.locktype
  AND blocking_locks.relation IS NOT DISTINCT FROM blocked_locks.relation
  AND blocking_locks.pid != blocked_locks.pid
JOIN pg_stat_activity blocking ON blocking.pid = blocking_locks.pid
WHERE NOT blocked_locks.granted
  AND blocked.query ILIKE '%bookings%';

-- 3. Kill a specific blocking transaction (replace <pid> with actual PID)
-- SELECT pg_terminate_backend(<pid>);

-- 4. Kill all idle transactions older than 1 minute (USE WITH CAUTION)
-- SELECT pg_terminate_backend(pid)
-- FROM pg_stat_activity
-- WHERE state = 'idle in transaction'
--   AND xact_start < now() - interval '1 minute'
--   AND pid != pg_backend_pid(); -- Don't kill your own session

