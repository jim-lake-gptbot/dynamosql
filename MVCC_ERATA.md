# MVCC errata

Behavior of `ENGINE=mvcc` tables that differs from MySQL 8.4 by design.

## Collations are NO PAD for indexing

Every collation is NO PAD for MVCC primary keys and secondary indexes, including `ascii_bin` and `ascii_general_ci`. Trailing spaces are significant in key and index equality and order.
