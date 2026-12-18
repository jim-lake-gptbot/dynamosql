SET SESSION sql_mode = 'STRICT_ALL_TABLES,NO_ENGINE_SUBSTITUTION';
SET SESSION transaction_isolation = 'bogus';
SET SESSION transaction_isolation = 'REPEATABLE READ';
SET SESSION transaction_isolation = NULL;
SET @@global.transaction_isolation = 'bogus';
SET @@global.transaction_isolation = 'REPEATABLE READ';
SET SESSION sql_mode = 'STRICT_TRANS_TABLES,NO_ENGINE_SUBSTITUTION';
