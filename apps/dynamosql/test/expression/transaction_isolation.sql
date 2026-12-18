SET SESSION sql_mode = 'STRICT_TRANS_TABLES,NO_ENGINE_SUBSTITUTION';
SET @orig_ti = @@global.transaction_isolation;

SELECT @@transaction_isolation AS d, @@session.transaction_isolation AS s, @@global.transaction_isolation AS g;

SET SESSION transaction_isolation = 'READ-COMMITTED';
SELECT @@session.transaction_isolation AS s, @@transaction_isolation AS sess;

SET SESSION transaction_isolation = 'read-committed';
SELECT @@session.transaction_isolation AS s;

SET SESSION transaction_isolation = 'Read-Committed';
SELECT @@session.transaction_isolation AS s;

SET SESSION transaction_isolation = 'repeatable-read';
SELECT @@session.transaction_isolation AS s;

SET SESSION transaction_isolation = DEFAULT;
SELECT @@session.transaction_isolation AS s;

SET @@session.transaction_isolation = 'READ-COMMITTED';
SELECT @@session.transaction_isolation AS s;

SET SESSION transaction_isolation = 'REPEATABLE-READ';
SELECT @@session.transaction_isolation AS s;

SET @@global.transaction_isolation = 'READ-COMMITTED';
SELECT @@global.transaction_isolation AS g;

SET @@global.transaction_isolation = 'repeatable-read';
SELECT @@global.transaction_isolation AS g;

SET @@global.transaction_isolation = @orig_ti;
SELECT @@global.transaction_isolation AS g;
