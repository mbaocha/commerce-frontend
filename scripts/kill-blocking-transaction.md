# Kill Blocking Transaction

## Current Blocking Transaction

**PID: 28808** is blocking cancellation operations.

## Quick Fix

Run this SQL command in your PostgreSQL database:

```sql
SELECT pg_terminate_backend(28808);
```

## Verify It's Gone

After killing it, verify the transaction is terminated:

```sql
SELECT pid, state, xact_start, query 
FROM pg_stat_activity 
WHERE pid = 28808;
```

If the query returns no rows, the transaction has been terminated.

## Find All Blocking Transactions

If you need to find all blocking transactions:

```sql
-- Find all idle transactions older than 5 seconds
SELECT 
  pid,
  usename,
  state,
  xact_start,
  query_start,
  now() - xact_start AS xact_age,
  left(query, 100) AS query_preview
FROM pg_stat_activity
WHERE state = 'idle in transaction'
  AND xact_start < now() - interval '5 seconds'
ORDER BY xact_start;

-- Find transactions blocking cancellations/refunds
SELECT
  blocked.pid AS blocked_pid,
  blocked.query AS blocked_query,
  blocking.pid AS blocking_pid,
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
  AND (blocked.query ILIKE '%cancellation%' OR blocked.query ILIKE '%refund%');
```

## Kill All Idle Transactions (Use With Caution)

```sql
-- Kill all idle transactions older than 1 minute
SELECT pg_terminate_backend(pid)
FROM pg_stat_activity
WHERE state = 'idle in transaction'
  AND xact_start < now() - interval '1 minute'
  AND pid != pg_backend_pid(); -- Don't kill your own session
```

## Prevention

The timeout mechanism is now in place, so future blocking transactions will:
1. Fail fast (after 2 seconds)
2. Show a user-friendly error message
3. Log diagnostic information about blockers

But you still need to kill the current blocker (PID 28808) to unblock operations.

