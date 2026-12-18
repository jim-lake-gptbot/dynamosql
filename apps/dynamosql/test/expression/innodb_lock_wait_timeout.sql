SET SESSION sql_mode = 'STRICT_TRANS_TABLES,NO_ENGINE_SUBSTITUTION';
SET @orig_ilwt = @@global.innodb_lock_wait_timeout;

SELECT @@innodb_lock_wait_timeout AS d, @@session.innodb_lock_wait_timeout AS s, @@global.innodb_lock_wait_timeout AS g;

SET SESSION innodb_lock_wait_timeout = 5;
SELECT @@session.innodb_lock_wait_timeout AS s, @@innodb_lock_wait_timeout AS sess;

SET SESSION innodb_lock_wait_timeout = 1;
SELECT @@session.innodb_lock_wait_timeout AS s;

SET SESSION innodb_lock_wait_timeout = 1073741824;
SELECT @@session.innodb_lock_wait_timeout AS s;

SET @@session.innodb_lock_wait_timeout = 120;
SELECT @@session.innodb_lock_wait_timeout AS s;

SET SESSION innodb_lock_wait_timeout = DEFAULT;
SELECT @@session.innodb_lock_wait_timeout AS s;

SET @@global.innodb_lock_wait_timeout = 77;
SELECT @@global.innodb_lock_wait_timeout AS g;

SET @@global.innodb_lock_wait_timeout = 1073741824;
SELECT @@global.innodb_lock_wait_timeout AS g;

SET @@global.innodb_lock_wait_timeout = @orig_ilwt;
SELECT @@global.innodb_lock_wait_timeout AS g;
