SET SESSION sql_mode = 'STRICT_TRANS_TABLES,NO_ENGINE_SUBSTITUTION';
SET @orig_lwt = @@global.lock_wait_timeout;

SET SESSION lock_wait_timeout = 5;
SELECT @@session.lock_wait_timeout AS s, @@lock_wait_timeout AS sess;

SET SESSION lock_wait_timeout = 0;
SELECT @@session.lock_wait_timeout AS s;

SET SESSION lock_wait_timeout = 31536001;
SELECT @@session.lock_wait_timeout AS s;

SET SESSION lock_wait_timeout = -5;
SELECT @@session.lock_wait_timeout AS s;

SET SESSION lock_wait_timeout = DEFAULT;
SELECT @@session.lock_wait_timeout AS s;

SET SESSION lock_wait_timeout = 31536000;
SELECT @@session.lock_wait_timeout AS s;

SET SESSION lock_wait_timeout = 1;
SELECT @@session.lock_wait_timeout AS s;

SET @@session.lock_wait_timeout = 120;
SELECT @@session.lock_wait_timeout AS s;

SET @@global.lock_wait_timeout = 77;
SELECT @@global.lock_wait_timeout AS g;

SET @@global.lock_wait_timeout = 0;
SELECT @@global.lock_wait_timeout AS g;

SET @@global.lock_wait_timeout = 31536001;
SELECT @@global.lock_wait_timeout AS g;

SET @@global.lock_wait_timeout = -5;
SELECT @@global.lock_wait_timeout AS g;

SET @@global.lock_wait_timeout = @orig_lwt;
SELECT @@global.lock_wait_timeout AS g;
