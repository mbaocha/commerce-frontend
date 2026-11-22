# Fix Blocking Transaction

## Quick Fix

Run this SQL command in your PostgreSQL database to kill the blocking transaction:

```sql
SELECT pg_terminate_backend(27730);
```

## Verify It's Gone

After killing it, verify the transaction is terminated:

```sql
SELECT pid, state, xact_start, query 
FROM pg_stat_activity 
WHERE pid = 27730;
```

If the query returns no rows, the transaction has been terminated.

## Test Cancellation Again

After killing PID 27730, try canceling booking #97 again. It should work immediately.

## If PID Changes

If you see a different PID blocking (the PID may change after restarting the app), use this query to find and kill all idle transactions:

```sql
-- Find all idle transactions
SELECT pid, usename, state, xact_start, now() - xact_start AS age, left(query, 100) AS query
FROM pg_stat_activity
WHERE state = 'idle in transaction'
  AND xact_start < now() - interval '5 seconds'
ORDER BY xact_start;

-- Kill a specific PID (replace <pid> with the actual PID)
SELECT pg_terminate_backend(<pid>);
```

## Prevention

The timeout mechanism is now in place, so future blocking transactions will:
1. Fail fast (after 2 seconds)
2. Show a user-friendly error message
3. Log diagnostic information about blockers

But you still need to kill the current blocker (PID 27730) to unblock operations.

