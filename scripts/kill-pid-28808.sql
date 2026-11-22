-- Kill blocking transaction PID 28808
-- This transaction is blocking cancellation operations

SELECT pg_terminate_backend(28808);

-- Verify it's gone
SELECT pid, state, xact_start, query 
FROM pg_stat_activity 
WHERE pid = 28808;

-- If still there, force kill
SELECT pg_terminate_backend(28808);

