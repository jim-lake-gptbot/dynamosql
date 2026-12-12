SELECT COUNT(*) AS n, SUM(id) AS s, MIN(id) AS lo, MAX(id) AS hi FROM mvcc_boot.many;
SELECT id, grp FROM mvcc_boot.many ORDER BY id;
SELECT grp, COUNT(*) AS n FROM mvcc_boot.many GROUP BY grp ORDER BY grp;
SELECT id FROM mvcc_boot.many WHERE grp = 3 ORDER BY id;
SELECT id, grp FROM mvcc_boot.many WHERE id = 101;
