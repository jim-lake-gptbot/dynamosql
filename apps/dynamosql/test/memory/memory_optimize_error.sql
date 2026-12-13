CREATE DATABASE IF NOT EXISTS opt_err_db;
USE opt_err_db;
OPTIMIZE TABLE information_schema.tables;
