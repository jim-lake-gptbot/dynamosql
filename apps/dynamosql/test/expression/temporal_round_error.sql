CREATE DATABASE IF NOT EXISTS temporal_round_err;
USE temporal_round_err;

-- TIME literals are not rounded or clamped; out of range values are errors
SELECT TIME '838:59:59.4' AS result;
SELECT TIME '838:59:59.9999995' AS result;
