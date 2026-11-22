-- Script to kill the blocking PID 29356
-- This PID is holding a lock on the cancellations table, blocking refund operations

SELECT pg_terminate_backend(29356);

-- Verify it's been terminated
SELECT pid, usename, state, query_start, query 
FROM pg_stat_activity 
WHERE pid = 29356;

