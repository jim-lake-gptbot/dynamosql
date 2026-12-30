const { expect } = require('chai');
const Parser = require('../src/parser').default
const { selectIntoToSQL } = require('../src/select')

describe('mysql', () => {
  const parser = new Parser();
  function getParsedSql(sql, opt) {
    const ast = parser.astify(sql, opt);
    return parser.sqlify(ast, opt);
  }
  const mariadb = { database: 'mariadb' }

  describe('select', () => {
    const SQL_LIST = [
      {
        title: 'basic regexp',
        sql: [
          "SELECT 'Michael!' REGEXP '.*';",
          "SELECT 'Michael!' REGEXP '.*'"
        ]
      },
      {
        title: 'basic regexp with newline',
        sql: [
          "SELECT 'new*\n*line' REGEXP 'new\\*.\\*line';",
          `SELECT 'new*\n*line' REGEXP 'new\\*.\\*line'`
        ]
      },
      {
        title: 'basic regexp with binary',
        sql: [
          "SELECT 'a' REGEXP '^[a-d]', 'a' REGEXP BINARY 'A';",
          "SELECT 'a' REGEXP '^[a-d]', 'a' REGEXP BINARY 'A'"
        ]
      },
      {
        title: 'regexp_instr',
        sql: [
          "SELECT REGEXP_INSTR('dog cat dog', 'dog');",
          "SELECT REGEXP_INSTR('dog cat dog', 'dog')"
        ]
      },
      {
        title: 'regexp_instr with pos',
        sql: [
          "SELECT REGEXP_INSTR('dog cat dog', 'dog', 2);",
          "SELECT REGEXP_INSTR('dog cat dog', 'dog', 2)"
        ]
      },
      {
        title: 'regexp_like',
        sql: [
          "SELECT REGEXP_LIKE('CamelCase', 'CAMELCASE');",
          "SELECT REGEXP_LIKE('CamelCase', 'CAMELCASE')"
        ]
      },
      {
        title: 'regexp_like with regex',
        sql: [
          "SELECT REGEXP_LIKE('fo\r\nfo', '^f.*$', 'm');",
          "SELECT REGEXP_LIKE('fo\r\nfo', '^f.*$', 'm')"
        ]
      },
      {
        title: 'regexp_like with collate',
        sql: [
          "SELECT REGEXP_LIKE('CamelCase', 'CAMELCASE' COLLATE utf8mb4_0900_as_cs);",
          "SELECT REGEXP_LIKE('CamelCase', 'CAMELCASE' COLLATE utf8mb4_0900_as_cs)"
        ]
      },
      {
        title: 'regexp_like with binary',
        sql: [
          "SELECT REGEXP_LIKE('a', 'A'), REGEXP_LIKE('a', BINARY 'A');",
          "SELECT REGEXP_LIKE('a', 'A'), REGEXP_LIKE('a', BINARY 'A')"
        ]
      },
      {
        title: 'regexp_replace',
        sql: [
          "SELECT REGEXP_REPLACE('abc def ghi', '[a-z]+', 'X', 1, 3);",
          "SELECT REGEXP_REPLACE('abc def ghi', '[a-z]+', 'X', 1, 3)"
        ]
      },
      {
        title: 'regexp_substr',
        sql: [
          "SELECT REGEXP_SUBSTR('abc def ghi', '[a-z]+', 1, 3);",
          "SELECT REGEXP_SUBSTR('abc def ghi', '[a-z]+', 1, 3)"
        ]
      },
      {
        title: 'window function',
        sql: [
          `SELECT
          store.NAME AS store,
          p1.date,
          sum( p1.show_num ) AS show_num,
          sum( p1.click_num ) AS click_num,
          round( sum( p1.click_num ) / sum( p1.show_num ), 4 ) AS click_rate,
          round( sum( p1.cost ) / sum( p1.click_num ), 2 ) AS cpc,
          round(
            sum( p1.cost ) / sum( p1.click_num ) * (
            sum( p1.click_num ) / sum( p1.show_num )) * 1000,
            2
          ) AS cpm,
          round( sum( p1.cost ) / sum( p1.add_cart_num ), 2 ) AS add_cart_cost,
          sum( p1.add_cart_num ) AS add_cart_num,
          round( sum( p1.add_cart_num ) / sum( p1.click_num ), 4 ) AS add_cart_rate,
          sum( p1.paid_order_num ) AS paid_order_num,
          round( sum( p1.cost ), 2 ) AS cost,
          round( sum( p1.paid_order_zmount ), 2 ) AS final_paid_order_amount,
          round( sum( sum( p1.cost )) over w, 2 ) AS cumulative_cost,
          round( sum( sum( p1.paid_order_zmount )) over w, 2 ) AS cumulative_final_paid_order_amount,
          round(( sum( sum( p1.paid_order_zmount )) over w )/( sum( sum( p1.cost )) over w ), 2 ) AS cumulative_roi,
          p3.second_day_paid_order_zmount AS second_day_paid_order_amount,
          round( p3.second_day_paid_order_zmount / sum( p1.cost ), 2 ) AS second_day_roi,
          round( sum( p1.paid_order_zmount )/ sum( p1.cost ), 2 ) AS final_roi
        FROM
          model_plangroup_15click AS p1
          LEFT JOIN (
          SELECT
            store,
            date,
            plan_group_name,
            max( upload_date ) AS max_upload_date
          FROM
            model_plangroup_15click
          WHERE
            model_plangroup_15click.upload_date IS NOT NULL
          GROUP BY
            store,
            date,
            plan_group_name
          ) AS p2 ON p1.store = p2.store
          AND p1.date = p2.date
          AND p1.plan_group_name = p2.plan_group_name
          AND p1.upload_date = p2.max_upload_date
          LEFT JOIN model_store AS store ON store.id = p1.store
          LEFT JOIN (
          SELECT
            p.store,
            p.date,
            round( sum( ifnull( paid_order_zmount, 0 )), 2 ) AS second_day_paid_order_zmount
          FROM
            model_plangroup_15click AS p
          WHERE
            DATEDIFF( p.upload_date, p.date ) = 1
          GROUP BY
            p.store,
            p.date
          ORDER BY
            p.store,
            p.date DESC
          ) AS p3 ON p1.store = p3.store
          AND p1.date = p3.date
        WHERE
          p2.max_upload_date IS NOT NULL
        GROUP BY
          p1.store,
          p1.date window w AS ( PARTITION BY p1.store, date_format( p1.date, "%Y%m" ) ORDER BY p1.date ROWS UNBOUNDED PRECEDING)
        ORDER BY
          p1.store,
          p1.date DESC`,
          'SELECT `store`.`NAME` AS `store`, `p1`.`date`, SUM(`p1`.`show_num`) AS `show_num`, SUM(`p1`.`click_num`) AS `click_num`, round(SUM(`p1`.`click_num`) / SUM(`p1`.`show_num`), 4) AS `click_rate`, round(SUM(`p1`.`cost`) / SUM(`p1`.`click_num`), 2) AS `cpc`, round(SUM(`p1`.`cost`) / SUM(`p1`.`click_num`) * (SUM(`p1`.`click_num`) / SUM(`p1`.`show_num`)) * 1000, 2) AS `cpm`, round(SUM(`p1`.`cost`) / SUM(`p1`.`add_cart_num`), 2) AS `add_cart_cost`, SUM(`p1`.`add_cart_num`) AS `add_cart_num`, round(SUM(`p1`.`add_cart_num`) / SUM(`p1`.`click_num`), 4) AS `add_cart_rate`, SUM(`p1`.`paid_order_num`) AS `paid_order_num`, round(SUM(`p1`.`cost`), 2) AS `cost`, round(SUM(`p1`.`paid_order_zmount`), 2) AS `final_paid_order_amount`, round(SUM(SUM(`p1`.`cost`)) OVER w, 2) AS `cumulative_cost`, round(SUM(SUM(`p1`.`paid_order_zmount`)) OVER w, 2) AS `cumulative_final_paid_order_amount`, round(SUM(SUM(`p1`.`paid_order_zmount`)) OVER w / SUM(SUM(`p1`.`cost`)) OVER w, 2) AS `cumulative_roi`, `p3`.`second_day_paid_order_zmount` AS `second_day_paid_order_amount`, round(`p3`.`second_day_paid_order_zmount` / SUM(`p1`.`cost`), 2) AS `second_day_roi`, round(SUM(`p1`.`paid_order_zmount`) / SUM(`p1`.`cost`), 2) AS `final_roi` FROM `model_plangroup_15click` AS `p1` LEFT JOIN (SELECT `store`, `date`, `plan_group_name`, MAX(`upload_date`) AS `max_upload_date` FROM `model_plangroup_15click` WHERE `model_plangroup_15click`.`upload_date` IS NOT NULL GROUP BY `store`, `date`, `plan_group_name`) AS `p2` ON `p1`.`store` = `p2`.`store` AND `p1`.`date` = `p2`.`date` AND `p1`.`plan_group_name` = `p2`.`plan_group_name` AND `p1`.`upload_date` = `p2`.`max_upload_date` LEFT JOIN `model_store` AS `store` ON `store`.`id` = `p1`.`store` LEFT JOIN (SELECT `p`.`store`, `p`.`date`, round(SUM(ifnull(`paid_order_zmount`, 0)), 2) AS `second_day_paid_order_zmount` FROM `model_plangroup_15click` AS `p` WHERE DATEDIFF(`p`.`upload_date`, `p`.`date`) = 1 GROUP BY `p`.`store`, `p`.`date` ORDER BY `p`.`store` ASC, `p`.`date` DESC) AS `p3` ON `p1`.`store` = `p3`.`store` AND `p1`.`date` = `p3`.`date` WHERE `p2`.`max_upload_date` IS NOT NULL GROUP BY `p1`.`store`, `p1`.`date` WINDOW w AS (PARTITION BY `p1`.`store`, date_format(`p1`.`date`, "%Y%m") ORDER BY `p1`.`date` ASC ROWS UNBOUNDED PRECEDING) ORDER BY `p1`.`store` ASC, `p1`.`date` DESC'
        ]
      },
      {
        title: 'on clause with function and expr',
        sql: [
          `select * from pg_database a
          join pg_database b
          on upper(a.datctype) = upper(b.datctype) AND a.oid = b.oid`,
          "SELECT * FROM `pg_database` AS `a` INNER JOIN `pg_database` AS `b` ON upper(`a`.`datctype`) = upper(`b`.`datctype`) AND `a`.`oid` = `b`.`oid`"
        ]
      },
      {
        title: 'trim function',
        sql: [
          `SELECT TRIM('.' from "....test.....") AS TrimmedString;`,
          'SELECT TRIM(\'.\' FROM "....test.....") AS `TrimmedString`'
        ]
      },
      {
        title: 'trim function with position',
        sql: [
          `SELECT TRIM(BOTH '.' from "....test.....") AS TrimmedString;`,
          'SELECT TRIM(BOTH \'.\' FROM "....test.....") AS `TrimmedString`'
        ]
      },
      {
        title: 'trim function with position',
        sql: [
          `SELECT TRIM(TRAILING  from " test ") AS TrimmedString;`,
          'SELECT TRIM(TRAILING FROM " test ") AS `TrimmedString`'
        ]
      },
      {
        title: 'trim function without config',
        sql: [
          `SELECT TRIM(" test ") AS TrimmedString;`,
          'SELECT TRIM(" test ") AS `TrimmedString`'
        ]
      },
      {
        title: 'column with start',
        sql: [
          `SELECT abc, * from tableName`,
          "SELECT `abc`, * FROM `tableName`"
        ]
      },
      {
        title: 'timestamp diff',
        sql: [
          'SELECT TIMESTAMPDIFF(SECOND,"2003-05-01 12:05:55","2003-05-01 12:06:32")',
          'SELECT TIMESTAMPDIFF(SECOND, "2003-05-01 12:05:55", "2003-05-01 12:06:32")'
        ],
      },
      {
        title: 'timestamp add',
        sql: [
          'SELECT TIMESTAMPADD(MINUTE,1,"2003-01-02")',
          'SELECT TIMESTAMPADD(MINUTE, 1, "2003-01-02")'
        ],
      },
      {
        title: 'create on update current_timestamp',
        sql: [
          "CREATE TABLE `t1` (`id` int(11) unsigned NOT NULL AUTO_INCREMENT, `name` varchar(64) NOT NULL DEFAULT 'ttt', `zf` int(10) unsigned zerofill DEFAULT NULL, `created_at` timestamp NULL DEFAULT now() on update now(), `updated_at` timestamp NULL DEFAULT NULL ON UPDATE CURRENT_TIMESTAMP, `last_modified_time` timestamp(4) NOT NULL DEFAULT '1970-01-01 00:00:00' ON UPDATE current_timestamp(4), PRIMARY KEY (`id`)) ENGINE=InnoDB AUTO_INCREMENT=5 DEFAULT CHARSET=utf8mb4 DATA DIRECTORY='/path/to/my/custom/directory';",
          "CREATE TABLE `t1` (`id` INT(11) UNSIGNED NOT NULL AUTO_INCREMENT, `name` VARCHAR(64) NOT NULL DEFAULT 'ttt', `zf` INT(10) UNSIGNED ZEROFILL DEFAULT NULL, `created_at` TIMESTAMP NULL DEFAULT now() ON UPDATE NOW(), `updated_at` TIMESTAMP NULL DEFAULT NULL ON UPDATE CURRENT_TIMESTAMP, `last_modified_time` TIMESTAMP(4) NOT NULL DEFAULT '1970-01-01 00:00:00' ON UPDATE CURRENT_TIMESTAMP(4), PRIMARY KEY (`id`)) ENGINE = INNODB AUTO_INCREMENT = 5 DEFAULT CHARSET = utf8mb4 DATA DIRECTORY = '/path/to/my/custom/directory'"
        ],
      },
      {
        title: 'insert ignore into',
        sql: [
          "INSERT IGNORE INTO t1 (c1, c2) VALUES (1,1)",
          "INSERT IGNORE INTO `t1` (c1, c2) VALUES (1,1)"
        ],
      },
      {
        title: 'insert ignore into without columns',
        sql: [
          "INSERT IGNORE INTO t1 VALUES (1, 'hi')",
          "INSERT IGNORE INTO `t1` VALUES (1,'hi')"
        ],
      },
      {
        title: 'select into',
        sql: [
          "select c1, c2 into t1 from t2",
          "SELECT `c1`, `c2` INTO `t1` FROM `t2`"
        ],
      },
      {
        title: 'in bracket',
        sql: [
          "SELECT * FROM `tableName` WHERE POSITION('\n' IN `largeText`) > 0;",
          "SELECT * FROM `tableName` WHERE POSITION('\n' IN `largeText`) > 0"
        ],
      },
      {
        title: 'in bracket in column',
        sql: [
          "SELECT POSITION('\n' IN `largeText`) AS `charPosition` FROM `tableName`;",
          "SELECT POSITION('\n' IN `largeText`) AS `charPosition` FROM `tableName`"
        ],
      },
      {
        title: 'triple single quote',
        sql: [
          "select '''1'''",
          "SELECT '''1'''"
        ]
      },
      {
        title: 'rlike column',
        sql: [
          "select c1 from t1 where 'abc' rlike c2",
          "SELECT `c1` FROM `t1` WHERE 'abc' RLIKE `c2`"
        ]
      },
      {
        title: 'column with bracket',
        sql: [
          'SELECT `T`.`ddd` FROM `TABLE` AS `T`',
          'SELECT `T`.`ddd` FROM `TABLE` AS `T`'
        ]
      },
      {
        title: 'limit clause support ? as placeholder',
        sql: [
          'SELECT t0.xid, t0.xname FROM ORG_DEFINTION t0 WHERE (t0.xname = ?) LIMIT ?',
          'SELECT `t0`.`xid`, `t0`.`xname` FROM `ORG_DEFINTION` AS `t0` WHERE (`t0`.`xname` = ?) LIMIT ?'
        ]
      },
      {
        title: 'count distinct without parentheses',
        sql: [
          'SELECT COUNT(DISTINCT IF(active = 1, dep_id, NULL)) AS active_deps FROM users',
          'SELECT COUNT(DISTINCT IF(`active` = 1, `dep_id`, NULL)) AS `active_deps` FROM `users`'
        ]
      },
      {
        title: 'drop table if exists',
        sql: [
          'DROP TABLE IF EXISTS event_log',
          'DROP TABLE IF EXISTS `event_log`'
        ]
      },
      {
        title: 'sql column name wrapped by bracket',
        sql: [
          'SELECT `sometable`.`id` FROM sometable',
          'SELECT `sometable`.`id` FROM `sometable`'
        ]
      },
      {
        title: 'assigning a value to a sql variable within a select query',
        sql: [
          "SELECT @id := cust_id FROM customers WHERE cust_id='customer name';",
          "SELECT @id := `cust_id` FROM `customers` WHERE `cust_id` = 'customer name'"
        ]
      },
      {
        title: 'support hexadecimal literals',
        sql: [
          "SELECT X'4D7953514C', 0x01AF, x'01afd' from t1 where id = 0x1ecc96ce15;",
          "SELECT X'4D7953514C', 0x01AF, X'01afd' FROM `t1` WHERE `id` = 0x1ecc96ce15"
        ]
      },
      {
        title: 'alter table set auto_increment',
        sql: [
          'ALTER TABLE myTable AUTO_INCREMENT = 1;',
          'ALTER TABLE `myTable` AUTO_INCREMENT = 1'
        ]
      },
      {
        title: 'show create view',
        sql: [
          'SHOW CREATE VIEW abc.test',
          'SHOW CREATE VIEW `abc`.`test`'
        ]
      },
      {
        title: 'show create event',
        sql: [
          'SHOW CREATE EVENT `monthly_gc`',
          'SHOW CREATE EVENT `monthly_gc`'
        ]
      },
      {
        title: 'show create procedure',
        sql: [
          'SHOW CREATE PROCEDURE get_jails',
          'SHOW CREATE PROCEDURE `get_jails`'
        ]
      },
      {
        title: 'with',
        sql: [
          'WITH cte AS (SELECT id, ROW_NUMBER() OVER (PARTITION BY id, uid ORDER BY time DESC) ranking FROM t) SELECT id FROM cte WHERE ranking = 1',
          'WITH `cte` AS (SELECT `id`, ROW_NUMBER() OVER (PARTITION BY `id`, `uid` ORDER BY `time` DESC) AS `ranking` FROM `t`) SELECT `id` FROM `cte` WHERE `ranking` = 1'
        ]
      },
      {
        title: 'parentheses in from table clause',
        sql: [
          'SELECT * FROM (user), (`name`)',
          'SELECT * FROM (`user`), (`name`)'
        ]
      },
      {
        title: 'parentheses in from table join clause',
        sql: [
          `select *
            from (\`t1\` \`eti\` join bagel on bagel.id = eti.id)
            ;
            select *
            from ((\`t1\`))
          `,
          'SELECT * FROM (`t1` AS `eti` INNER JOIN `bagel` ON `bagel`.`id` = `eti`.`id`) ; SELECT * FROM ((`t1`))'
        ]
      },

      {
        title: 'blob data type',
        sql: [
          'CREATE TABLE `undo_log` (`id` bigint(20) NOT NULL AUTO_INCREMENT, `branch_id` bigint(20) NOT NULL, `xid` varchar(100) NOT NULL, `context` varchar(128) NOT NULL, `rollback_info` longblob NOT NULL, `log_status` int(11) NOT NULL, `log_created` datetime NOT NULL, `log_modified` datetime NOT NULL, `ext` varchar(100) DEFAULT NULL,PRIMARY KEY (`id` ASC) USING BTREE, UNIQUE KEY `ux_undo_log` (`xid` ASC, `branch_id` DESC) USING BTREE) ENGINE=InnoDB DEFAULT CHARSET=utf8 ROW_FORMAT=DYNAMIC;',
          'CREATE TABLE `undo_log` (`id` BIGINT(20) NOT NULL AUTO_INCREMENT, `branch_id` BIGINT(20) NOT NULL, `xid` VARCHAR(100) NOT NULL, `context` VARCHAR(128) NOT NULL, `rollback_info` LONGBLOB NOT NULL, `log_status` INT(11) NOT NULL, `log_created` DATETIME NOT NULL, `log_modified` DATETIME NOT NULL, `ext` VARCHAR(100) DEFAULT NULL, PRIMARY KEY (`id` ASC) USING BTREE, UNIQUE KEY `ux_undo_log` (`xid` ASC, `branch_id` DESC) USING BTREE) ENGINE = INNODB DEFAULT CHARSET = utf8 ROW_FORMAT = DYNAMIC',
        ]
      },
      {
        title: 'positive number by plus sign',
        sql: [
          'select +5; select -5',
          'SELECT 5 ; SELECT -5'
        ]
      },
      {
        title: 'support xor operator',
        sql: [
          'SELECT (true xor false)',
          'SELECT (TRUE XOR FALSE)'
        ]
      },
      {
        title: 'logical operator without parentheses',
        sql: [
          'SELECT true OR false AND true;',
          'SELECT TRUE OR FALSE AND TRUE'
        ]
      },
      {
        title: 'logical operator in expr',
        sql: [
          'SELECT x>3 || x<9 && x=3;',
          'SELECT `x` > 3 || `x` < 9 && `x` = 3'
        ]
      },
      {
        title: 'escape double quoted',
        sql: [
          'SELECT "foo""bar" AS col;',
          'SELECT "foo""bar" AS `col`'
        ]
      },
      {
        title: 'escape quote',
        sql: [
          'SELECT * FROM t WHERE column1 = "foo\'bar"',
          'SELECT * FROM `t` WHERE `column1` = "foo\'bar"'
        ]
      },
      {
        title: 'escape bracket quoted',
        sql: [
          'SELECT `foo``bar`',
          'SELECT `foo``bar`'
        ]
      },
      {
        title: 'insert set statement without into',
        sql: [
          'insert t1 set c1 = 1',
          'INSERT `t1` SET `c1` = 1'
        ]
      },
      {
        title: 'support $ in alias ident',
        sql: [
          'select 1 as stuff$id from dual',
          'SELECT 1 AS `stuff$id` FROM DUAL',
        ]
      },
      {
        title: 'group concat with separator',
        sql: [
          "select GROUP_CONCAT(DISTINCT abc order by abc separator ';') as abc from business_table",
          "SELECT GROUP_CONCAT(DISTINCT `abc` ORDER BY `abc` ASC SEPARATOR ';') AS `abc` FROM `business_table`"
        ]
      },
      {
        title: 'group concat',
        sql: [
          `select
          (SELECT group_concat(v SEPARATOR ', ' )
          FROM category_table WHERE category = 3)
          AS category
          FROM fssa_esg_issues
          group by id`,
          "SELECT (SELECT GROUP_CONCAT(`v` SEPARATOR ', ') FROM `category_table` WHERE `category` = 3) AS `category` FROM `fssa_esg_issues` GROUP BY `id`",
        ]
      },
      {
        title: 'natural charset strings',
        sql: [
          "SELECT N'hello'",
          "SELECT N'hello'",
        ]
      },
      {
        title: '_latin1 string',
        sql: [
          "SELECT _latin1 x'AAFF00';",
          "SELECT _LATIN1 X'AAFF00'"
        ]
      },
      {
        title: 'binary string without x',
        sql: [
          "SELECT _binary 'hello';",
          "SELECT _BINARY 'hello'"
        ]
      },
      {
        title: 'geometry type',
        sql: [
          `CREATE TABLE \`GeoCoordinateTable\` (
            \`geoCoordinate\` point NOT NULL
          ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`,
          'CREATE TABLE `GeoCoordinateTable` (`geoCoordinate` POINT NOT NULL) ENGINE = INNODB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_ai_ci'
        ]
      },
      {
        title: 'have clause with parentheses',
        sql: [
          `SELECT col1, col2
          FROM table1
          HAVING (col1 LIKE '%foo%' OR
                  col2 LIKE '%bar%')
             AND col1 <> 'test'`,
          "SELECT `col1`, `col2` FROM `table1` HAVING (`col1` LIKE '%foo%' OR `col2` LIKE '%bar%') AND `col1` <> 'test'"
        ]
      },
      {
        title: 'regexep right could be function call',
        sql: [
          `select
          (SELECT group_concat(v)
          FROM keyperson WHERE e.keyperson
          REGEXP concat('\b', k, '\b'))
          AS keyperson
          FROM abc e`,
          "SELECT (SELECT GROUP_CONCAT(`v`) FROM `keyperson` WHERE `e`.`keyperson` REGEXP concat('\b', `k`, '\b')) AS `keyperson` FROM `abc` AS `e`"
        ]
      },
      {
        title: 'set op UNION',
        sql: [
          `SELECT * FROM (SELECT 1) union SELECT * FROM (SELECT 2)`,
          'SELECT * FROM (SELECT 1) UNION SELECT * FROM (SELECT 2)'
        ]
      },
      {
        title: 'set op UNION ALL',
        sql: [
          `SELECT * FROM (SELECT 1) union all SELECT * FROM (SELECT 2)`,
          'SELECT * FROM (SELECT 1) UNION ALL SELECT * FROM (SELECT 2)'
        ]
      },
      {
        title: 'set op UNION DISTINCT',
        sql: [
          `SELECT * FROM (SELECT 1) union distinct SELECT * FROM (SELECT 2)`,
          'SELECT * FROM (SELECT 1) UNION DISTINCT SELECT * FROM (SELECT 2)'
        ]
      },
      {
        title: 'set op INTERSECT',
        sql: [
          `SELECT * FROM (SELECT 1) intersect SELECT * FROM (SELECT 2)`,
          'SELECT * FROM (SELECT 1) INTERSECT SELECT * FROM (SELECT 2)'
        ]
      },
      {
        title: 'set op minus',
        sql: [
          `SELECT * FROM (SELECT 1) minus SELECT * FROM (SELECT 2)`,
          'SELECT * FROM (SELECT 1) MINUS SELECT * FROM (SELECT 2)'
        ]
      },
      {
        title: 'index column length',
        sql: [
          'CREATE TABLE `Translation` (`id` char(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,`en-GB` text,PRIMARY KEY (`id`),KEY `Translation_en-GB_btree_idx` (`en-GB`(768))) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci',
          'CREATE TABLE `Translation` (`id` CHAR(36) NOT NULL CHARACTER SET ascii COLLATE ascii_bin, `en-GB` TEXT, PRIMARY KEY (`id`), KEY Translation_en-GB_btree_idx (`en-GB` (768))) ENGINE = INNODB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_ai_ci',
        ]
      },
      {
        title: 'update after with clause',
        sql: [
          `with oops as (
            SELECT from_name,to_ccn, to_name
            from dolt_commit_diff_hospitals where from_commit = 'qtd6vb07pq7bfgt67m863anntm6fpu7n'
            and to_commit = 'p730obnbmihnlq54uvenck13h12f7831'
            and from_name <> to_name
            )
            update hospitals h
            join oops o
                on h.ccn = o.to_ccn
                and h.name <> o.from_name
            set h.name = o.from_name
          `,
          "WITH `oops` AS (SELECT `from_name`, `to_ccn`, `to_name` FROM `dolt_commit_diff_hospitals` WHERE `from_commit` = 'qtd6vb07pq7bfgt67m863anntm6fpu7n' AND `to_commit` = 'p730obnbmihnlq54uvenck13h12f7831' AND `from_name` <> `to_name`) UPDATE `hospitals` AS `h` INNER JOIN `oops` AS `o` ON `h`.`ccn` = `o`.`to_ccn` AND `h`.`name` <> `o`.`from_name` SET `h`.`name` = `o`.`from_name`"
        ]
      },
      {
        title: 'cross join',
        sql: [
          'select A.id,B.name from A CROSS JOIN B',
          'SELECT `A`.`id`, `B`.`name` FROM `A` CROSS JOIN `B`'
        ]
      },
      {
        title: 'case when list',
        sql: [
          `select A.id,B.name
          from A, B
          where
          CASE
              when A.id = 0 then B.name in ('aaa', 'bbb')
              when A.id = 1 then B.name in ('bbb', 'ccc')
              when A.id = 2 then B.name in ('ccc', 'ddd')
          end;`,
          "SELECT `A`.`id`, `B`.`name` FROM `A`, `B` WHERE CASE WHEN `A`.`id` = 0 THEN `B`.`name` IN ('aaa', 'bbb') WHEN `A`.`id` = 1 THEN `B`.`name` IN ('bbb', 'ccc') WHEN `A`.`id` = 2 THEN `B`.`name` IN ('ccc', 'ddd') END"
        ]
      },
      {
        title: 'drop database or schema stmt',
        sql: [
          'DROP DATABASE IF EXISTS dbName; drop schema abc',
          'DROP DATABASE IF EXISTS `dbName` ; DROP SCHEMA `abc`'
        ]
      },
      {
        title: 'create table with multiple data types',
        sql: [
          "CREATE TABLE `table_name` (`type_TINYINT` tinyint DEFAULT NULL, `type_SMALLINT` smallint DEFAULT NULL, `type_MEDIUMINT` mediumint DEFAULT NULL, `type_INT` int DEFAULT NULL, `type_BIGINT` bigint DEFAULT NULL, `type_FLOAT` float DEFAULT NULL, `type_DOUBLE` double DEFAULT NULL, `type_BIT` bit(1) DEFAULT NULL, `type_DATE` date DEFAULT NULL, `type_TIME` time DEFAULT NULL, `type_DATETIME` datetime DEFAULT NULL, `type_TIMESTAMP` timestamp NULL DEFAULT NULL, `type_YEAR` year DEFAULT NULL, `type_CHAR` char(10) DEFAULT NULL, `type_VARCHAR` varchar(255) DEFAULT NULL, `type_DECIMAL` decimal(10,2) DEFAULT NULL, `type_NUMERIC` decimal(10,2) DEFAULT NULL, `type_TINYTEXT` tinytext, `type_TEXT` text, `type_MEDIUMTEXT` mediumtext, `type_LONGTEXT` longtext, `type_ENUM` enum('A','B','C') DEFAULT NULL, `type_SET` set('A','B','C') DEFAULT NULL, `type_BINARY` binary(10) DEFAULT NULL, `type_VARBINARY` varbinary(255) DEFAULT NULL, `type_TINYBLOB` tinyblob, `type_BLOB` blob, `type_MEDIUMBLOB` mediumblob, `type_LONGBLOB` longblob) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci",
          "CREATE TABLE `table_name` (`type_TINYINT` TINYINT DEFAULT NULL, `type_SMALLINT` SMALLINT DEFAULT NULL, `type_MEDIUMINT` MEDIUMINT DEFAULT NULL, `type_INT` INT DEFAULT NULL, `type_BIGINT` BIGINT DEFAULT NULL, `type_FLOAT` FLOAT DEFAULT NULL, `type_DOUBLE` DOUBLE DEFAULT NULL, `type_BIT` BIT(1) DEFAULT NULL, `type_DATE` DATE DEFAULT NULL, `type_TIME` TIME DEFAULT NULL, `type_DATETIME` DATETIME DEFAULT NULL, `type_TIMESTAMP` TIMESTAMP NULL DEFAULT NULL, `type_YEAR` YEAR DEFAULT NULL, `type_CHAR` CHAR(10) DEFAULT NULL, `type_VARCHAR` VARCHAR(255) DEFAULT NULL, `type_DECIMAL` DECIMAL(10, 2) DEFAULT NULL, `type_NUMERIC` DECIMAL(10, 2) DEFAULT NULL, `type_TINYTEXT` TINYTEXT, `type_TEXT` TEXT, `type_MEDIUMTEXT` MEDIUMTEXT, `type_LONGTEXT` LONGTEXT, `type_ENUM` ENUM('A', 'B', 'C') DEFAULT NULL, `type_SET` SET('A', 'B', 'C') DEFAULT NULL, `type_BINARY` BINARY(10) DEFAULT NULL, `type_VARBINARY` VARBINARY(255) DEFAULT NULL, `type_TINYBLOB` TINYBLOB, `type_BLOB` BLOB, `type_MEDIUMBLOB` MEDIUMBLOB, `type_LONGBLOB` LONGBLOB) ENGINE = INNODB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_ai_ci",
        ],
      },
      {
        title: 'remove type keyword',
        sql: [
          `ALTER TABLE test ADD
          type varchar(255) NOT NULL DEFAULT ('default');`,
          "ALTER TABLE `test` ADD `type` VARCHAR(255) NOT NULL DEFAULT ('default')"
        ]
      },
      {
        title: 'string concatenator in where clause',
        sql: [
          "SELECT * from tests where name = 'test' || 'abc';",
          "SELECT * FROM `tests` WHERE `name` = 'test' || 'abc'"
        ]
      },
      {
        title: 'show create table',
        sql: [
          'SHOW CREATE TABLE `debug`',
          'SHOW CREATE TABLE `debug`'
        ]
      },
      {
        title: 'drop view stmt',
        sql: [
          'drop view test_view cascade',
          'DROP VIEW `test_view` CASCADE'
        ]
      },
      {
        title: 'column name startswith "column"',
        sql: [
          'ALTER TABLE table_name ADD column4 varchar(255)',
          'ALTER TABLE `table_name` ADD `column4` VARCHAR(255)'
        ]
      },
      {
        title: 'convert number to data type',
        sql: [
          'select convert(150, char)',
          'SELECT CONVERT(150, CHAR)'
        ]
      },
      {
        title: 'convert func to data type',
        sql: [
          'SELECT CONVERT(SEC_TO_TIME(2378), TIME);',
          'SELECT CONVERT(SEC_TO_TIME(2378), TIME)'
        ]
      },
      {
        title: 'drop trigger',
        sql: [
          'drop trigger schema1.trigger1',
          'DROP TRIGGER `schema1`.`trigger1`'
        ]
      },
      {
        title: 'drop trigger if exists',
        sql: [
          'drop trigger if exists trigger1',
          'DROP TRIGGER IF EXISTS `trigger1`'
        ]
      },
      {
        title: 'create trigger',
        sql: [
          'create trigger trigger1 before update on merge for each row set NEW.updated_at = current_timestamp()',
          'CREATE TRIGGER `trigger1` BEFORE UPDATE ON `merge` FOR EACH ROW SET `NEW`.`updated_at` = CURRENT_TIMESTAMP()'
        ]
      },
      {
        title: 'create trigger with trigger order',
        sql: [
          'create trigger trigger1 before update on merge for each row  follows trigger2 set NEW.updated_at = current_timestamp()',
          'CREATE TRIGGER `trigger1` BEFORE UPDATE ON `merge` FOR EACH ROW FOLLOWS `trigger2` SET `NEW`.`updated_at` = CURRENT_TIMESTAMP()'
        ]
      },
      {
        title: 'show columns from table',
        sql: [
          'SHOW COLUMNS FROM table_name',
          'SHOW COLUMNS FROM `table_name`'
        ]
      },
      {
        title: 'show indexes from table',
        sql: [
          'SHOW INDEXES FROM table_name',
          'SHOW INDEXES FROM `table_name`'
        ]
      },
      {
        title: 'show triggers',
        sql: [
          'SHOW TRIGGERS',
          'SHOW TRIGGERS'
        ]
      },
      {
        title: 'show status',
        sql: [
          'SHOW PROCEDURE STATUS',
          'SHOW PROCEDURE STATUS'
        ]
      },
      {
        title: 'alter table modify column',
        sql: [
          "ALTER TABLE gifshow.reporter MODIFY Column update_at BIGINT UNSIGNED NOT NULL COMMENT 'update_at';",
          "ALTER TABLE `gifshow`.`reporter` MODIFY COLUMN `update_at` BIGINT UNSIGNED NOT NULL COMMENT 'update_at'"
        ]
      },
      {
        title: 'escape char patten matching',
        sql: [
          "select c1 from t1 where c2 like 'abc' escape '!'",
          "SELECT `c1` FROM `t1` WHERE `c2` LIKE 'abc' ESCAPE '!'"
        ]
      },
      {
        title: 'frac can be missing',
        sql: [
          'SELECT *, a*1., b FROM t',
          'SELECT *, `a` * 1, `b` FROM `t`'
        ]
      },
      {
        title: 'show tables',
        sql: [
          'show tables',
          'SHOW TABLES',
        ]
      },
      {
        title: 'create table with set dataType',
        sql: [
          "CREATE TABLE `users` (`id` int unsigned NOT NULL AUTO_INCREMENT, `name` varchar(20) DEFAULT NULL, `score` float DEFAULT '0', `coins` set('gold','silver','bronze','white','black') DEFAULT NULL, PRIMARY KEY (`id`), UNIQUE KEY `name` (`name`)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_c",
          "CREATE TABLE `users` (`id` INT UNSIGNED NOT NULL AUTO_INCREMENT, `name` VARCHAR(20) DEFAULT NULL, `score` FLOAT DEFAULT '0', `coins` SET('gold', 'silver', 'bronze', 'white', 'black') DEFAULT NULL, PRIMARY KEY (`id`), UNIQUE KEY `name` (`name`)) ENGINE = INNODB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_ai_c",
        ]
      },
      {
        title: 'nested subqueries',
        sql: [
          'select t.a,(select ( select POW(1 + 3, 2) from dual) from dual) from db.t',
          'SELECT `t`.`a`, (SELECT (SELECT POW(1 + 3, 2) FROM DUAL) FROM DUAL) FROM `db`.`t`'
        ]
      },
      {
        title: 'grant priv all',
        sql: [
          "GRANT ALL ON db1.* TO 'jeffrey'@'localhost';",
          "GRANT ALL ON `db1`.* TO 'jeffrey'@'localhost'"
        ]
      },
      {
        title: 'grant role',
        sql: [
          "GRANT 'role1', 'role2' TO 'user1'@'localhost', 'user2'@'localhost';",
          "GRANT 'role1', 'role2' TO 'user1'@'localhost', 'user2'@'localhost'"
        ]
      },
      {
        title: 'grant to role',
        sql: [
          "GRANT SELECT ON world.* TO 'role3';",
          "GRANT SELECT ON `world`.* TO 'role3'"
        ]
      },
      {
        title: 'grant priv type',
        sql: [
          "GRANT SELECT, INSERT ON mydb.* TO 'someuser'@'somehost';",
          "GRANT SELECT, INSERT ON `mydb`.* TO 'someuser'@'somehost'"
        ]
      },
      {
        title: 'grant priv type with columns',
        sql: [
          "GRANT SELECT (col1), INSERT (col1, col2) ON mydb.mytbl TO 'someuser'@'somehost';",
          "GRANT SELECT (`col1`), INSERT (`col1`, `col2`) ON `mydb`.`mytbl` TO 'someuser'@'somehost'"
        ]
      },
      {
        title: 'grant proxy',
        sql: [
          "GRANT PROXY ON 'localuser'@'localhost' TO 'externaluser'@'somehost';",
          "GRANT PROXY ON 'localuser'@'localhost' TO 'externaluser'@'somehost'"
        ]
      },
      {
        title: 'grant with option',
        sql: [
          "GRANT ALL ON *.* TO 'someuser'@'somehost' WITH GRANT OPTION",
          "GRANT ALL ON *.* TO 'someuser'@'somehost' WITH GRANT OPTION"
        ]
      },
      {
        title: 'convert using',
        sql: [
          `select convert(json_unquote(json_extract('{"thing": "252"}', "$.thing")) using utf8);`,
          `SELECT CONVERT(json_unquote(json_extract('{"thing": "252"}', "$.thing")) USING UTF8)`
        ]
      },
      {
        title: 'table option checksum and delay_key_write',
        sql: [
          'create table `users` (id int(11) not null) ENGINE=InnoDB AUTO_INCREMENT=10833 DEFAULT CHARSET=utf8 CHECKSUM=1 DELAY_KEY_WRITE=1 ROW_FORMAT=DYNAMIC',
          'CREATE TABLE `users` (`id` INT(11) NOT NULL) ENGINE = INNODB AUTO_INCREMENT = 10833 DEFAULT CHARSET = utf8 CHECKSUM = 1 DELAY_KEY_WRITE = 1 ROW_FORMAT = DYNAMIC'
        ]
      },
      {
        title: 'column with db prefix',
        sql: [
          'SELECT d.t.* FROM d.t',
          'SELECT `d`.`t`.* FROM `d`.`t`'
        ]
      },
      {
        title: 'extract year-month',
        sql: [
          "SELECT EXTRACT(YEAR_MONTH FROM '2023-10-10')",
          "SELECT EXTRACT(YEAR_MONTH FROM '2023-10-10')"
        ]
      },
      {
        title: 'table name starts with number',
        sql: [
          'SELECT * FROM 2023t',
          'SELECT * FROM `2023t`'
        ]
      },
      {
        title: 'table name starts with lodash ignore keywords',
        sql: [
          'SELECT * FROM _rows',
          'SELECT * FROM `_rows`'
        ]
      },
      {
        title: 'insert ignore into',
        sql: [
          'INSERT IGNORE INTO tableName SET id=1',
          'INSERT IGNORE INTO `tableName` SET `id` = 1'
        ]
      },
      {
        title: 'expr in column',
        sql: [
          'SELECT col_1 = 0 AS is_admin FROM sample_table;',
          'SELECT `col_1` = 0 AS `is_admin` FROM `sample_table`'
        ]
      },
      {
        title: 'set column name is keyword',
        sql: [
          "UPDATE go_draw_type SET go=0, drawType=0, changeTag=(go_draw_type.changeTag + 1), modifiedAt='2023-11-09 20:27:47.735 UTC' WHERE (go_draw_type.id IN (405) AND (go_draw_type.uuid='1EE7DD91-2893-4296-A3C6-F7F5A62A134F' AND 1=1))",
          "UPDATE `go_draw_type` SET `go` = 0, `drawType` = 0, `changeTag` = (`go_draw_type`.`changeTag` + 1), `modifiedAt` = '2023-11-09 20:27:47.735 UTC' WHERE (`go_draw_type`.`id` IN (405) AND (`go_draw_type`.`uuid` = '1EE7DD91-2893-4296-A3C6-F7F5A62A134F' AND 1 = 1))"
        ]
      },
      {
        title: 'unary operator',
        sql: [
          'SELECT -foo > 0; SELECT +foo > 0; SELECT ~foo > 0; SELECT !1 > 0',
          'SELECT -`foo` > 0 ; SELECT +`foo` > 0 ; SELECT ~`foo` > 0 ; SELECT !1 > 0'
        ]
      },
      {
        title: 'alter drop index',
        sql: [
          'ALTER TABLE table_name DROP INDEX index_name',
          'ALTER TABLE `table_name` DROP INDEX index_name'
        ]
      },
      {
        title: 'alter drop key',
        sql: [
          'ALTER TABLE table_name DROP key `key_name`',
          'ALTER TABLE `table_name` DROP KEY `key_name`'
        ]
      },
      {
        title: 'count args',
        sql: [
          'SELECT COUNT((A.col_1 = "03" AND A.col_2 ="") OR NULL) FROM sample_table A;',
          'SELECT COUNT((`A`.`col_1` = "03" AND `A`.`col_2` = "") OR NULL) FROM `sample_table` AS `A`'
        ]
      },
      {
        title: 'create user',
        sql: [
          "CREATE USER 'john'@'localhost' IDENTIFIED BY 'johnDoe1@'",
          "CREATE USER 'john'@'localhost' IDENTIFIED BY 'johnDoe1@'"
        ]
      },
      {
        title: 'cc',
        sql: [
          "CREATE USER 'joe'@'10.0.0.1' DEFAULT ROLE administrator, developer;",
          "CREATE USER 'joe'@'10.0.0.1' DEFAULT ROLE 'administrator', 'developer'"
        ]
      },
      {
        title: 'create user with password option',
        sql: [
          `CREATE USER 'jeffrey'@'localhost'
          IDENTIFIED WITH caching_sha2_password BY 'new_password'
          default role administrator, developer
          require x509
          with max_queries_per_hour 100
          PASSWORD EXPIRE INTERVAL 180 DAY
          FAILED_LOGIN_ATTEMPTS 3 PASSWORD_LOCK_TIME 2 account lock attribute '{"fname": "James", "lname": "Scott", "phone": "123-456-7890"}';`,
          `CREATE USER 'jeffrey'@'localhost' IDENTIFIED WITH caching_sha2_password BY 'new_password' DEFAULT ROLE 'administrator', 'developer' REQUIRE X509 WITH MAX_QUERIES_PER_HOUR 100 PASSWORD EXPIRE INTERVAL 180 DAY FAILED_LOGIN_ATTEMPTS 3 PASSWORD_LOCK_TIME 2 ACCOUNT LOCK ATTRIBUTE '{"fname": "James", "lname": "Scott", "phone": "123-456-7890"}'`
        ]
      },
      {
        title: 'check constraint',
        sql: [
          `CREATE TABLE \`table\`(
            \`name\` VARCHAR(255) CHECK(\`name\` LIKE 'ABC%' AND LENGTH(\`name\`) >= 5),
            \`Int11\` int(11) DEFAULT NULL CHECK (\`Int11\` MOD 5 = 0)
          );`,
          "CREATE TABLE `table` (`name` VARCHAR(255) CHECK (`name` LIKE 'ABC%' AND LENGTH(`name`) >= 5), `Int11` INT(11) DEFAULT NULL CHECK (`Int11` MOD 5 = 0))"
        ]
      },
      {
        title: 'show index',
        sql: [
          'show index from user',
          'SHOW INDEX FROM `user`'
        ]
      },
      {
        title: 'collate in where clause include parentheses',
        sql: [
          "SELECT * FROM product WHERE (id = '1' OR id = '2') COLLATE utf8mb4_general_ci;",
          "SELECT * FROM `product` WHERE (`id` = '1' OR `id` = '2') COLLATE utf8mb4_general_ci"
        ]
      },
      {
        title: 'count args',
        sql: [
          `SELECT
          DATE( o.date ) AS date,
          COUNT( DISTINCT o.user_id, operation_type = 0 OR NULL ) AS operateOpenCount,
          COUNT( DISTINCT o.user_id, ( operation_type = 0 AND jump_status = 3 ) OR NULL ) AS realityOpenCount,
          COUNT( DISTINCT o.user_id, operation_type = 1 OR NULL ) AS operateCloseCount,
          COUNT( DISTINCT o.user_id, ( operation_type = 1 AND jump_status = 3 ) OR NULL ) AS realityCloseCount
        FROM
          (
        SELECT
          id,
          user_id,
          operation_type,
          jump_status,
          operation_time,
          rider_type,
        IF
          ( EXTRACT( HOUR FROM operation_time ) >= 16, DATE_ADD( DATE( operation_time ), INTERVAL 1 DAY ), DATE( operation_time ) ) AS date
        FROM
          labour_insurance_operation
          ) AS o
          LEFT JOIN labour_user u ON o.user_id = u.id
          LEFT JOIN labour_user_group_user gu ON o.user_id = gu.user_id
          AND gu.STATUS = 0
        GROUP BY
          o.date`,
          'SELECT DATE(`o`.`date`) AS `date`, COUNT(DISTINCT `o`.`user_id`, `operation_type` = 0 OR NULL) AS `operateOpenCount`, COUNT(DISTINCT `o`.`user_id`, (`operation_type` = 0 AND `jump_status` = 3) OR NULL) AS `realityOpenCount`, COUNT(DISTINCT `o`.`user_id`, `operation_type` = 1 OR NULL) AS `operateCloseCount`, COUNT(DISTINCT `o`.`user_id`, (`operation_type` = 1 AND `jump_status` = 3) OR NULL) AS `realityCloseCount` FROM (SELECT `id`, `user_id`, `operation_type`, `jump_status`, `operation_time`, `rider_type`, IF(EXTRACT(HOUR FROM `operation_time`) >= 16, DATE_ADD(DATE(`operation_time`), INTERVAL 1 DAY), DATE(`operation_time`)) AS `date` FROM `labour_insurance_operation`) AS `o` LEFT JOIN `labour_user` AS `u` ON `o`.`user_id` = `u`.`id` LEFT JOIN `labour_user_group_user` AS `gu` ON `o`.`user_id` = `gu`.`user_id` AND `gu`.`STATUS` = 0 GROUP BY `o`.`date`'
        ]
      },
      {
        title: 'alter table with after column',
        sql: [
          "ALTER TABLE product MODIFY COLUMN type enum('one','two') NOT NULL AFTER name",
          "ALTER TABLE `product` MODIFY COLUMN `type` ENUM('one', 'two') NOT NULL AFTER `name`"
        ]
      },
      {
        title: 'alter table with first column',
        sql: [
          "ALTER TABLE product MODIFY COLUMN type enum('one','two') NOT NULL FIRST",
          "ALTER TABLE `product` MODIFY COLUMN `type` ENUM('one', 'two') NOT NULL FIRST"
        ]
      },
      {
        title: 'create table with check constraint',
        sql: [
          'CREATE TABLE `Pattern` (`IsInterpolated` INT NOT NULL, `Value` DOUBLE, CONSTRAINT `CHK_Value_IsInterpolated` CHECK ((`Value` IS NOT NULL) OR (`IsInterpolated` = 0)));',
          'CREATE TABLE `Pattern` (`IsInterpolated` INT NOT NULL, `Value` DOUBLE, CONSTRAINT `CHK_Value_IsInterpolated` CHECK ((`Value` IS NOT NULL) OR (`IsInterpolated` = 0)))'
        ]
      },
      {
        title: 'expr in aggr func',
        sql: [
          'select a.*,sum(b.f_hits_number) hits,sum(b.f_helpful=1) helpful from t_xxxx a left join t_bbb b on a.f_id = b.question_name_id group by a.f_id',
          'SELECT `a`.*, SUM(`b`.`f_hits_number`) AS `hits`, SUM(`b`.`f_helpful` = 1) AS `helpful` FROM `t_xxxx` AS `a` LEFT JOIN `t_bbb` AS `b` ON `a`.`f_id` = `b`.`question_name_id` GROUP BY `a`.`f_id`'
        ]
      },
      {
        title: 'like "\\t" in string',
        sql: [
          "SELECT d.Fdrug_hash_id FROM t_xxxx d where  d.Fapproval_number like '\tH20190022%'",
          "SELECT `d`.`Fdrug_hash_id` FROM `t_xxxx` AS `d` WHERE `d`.`Fapproval_number` LIKE '\tH20190022%'"
        ]
      },
      {
        title: 'multiple set',
        sql: [
          "SET @_mystoredprocedure_0='1',@_mystoredprocedure_1='2'",
          "SET @_mystoredprocedure_0 = '1', @_mystoredprocedure_1 = '2'"
        ]
      },
      {
        title: 'create table for key',
        sql: [
          `CREATE TABLE some_table (
            col JSON,
            KEY \`idx_col\` ((CAST(\`col\` AS CHAR(12) ARRAY)))
          );`,
          'CREATE TABLE `some_table` (`col` JSON, KEY idx_col ((CAST(`col` AS CHAR(12) ARRAY))))'
        ]
      },
      {
        title: 'with rollup',
        sql: [
          'SELECT year, country, product, SUM(profit) AS profit FROM sales GROUP BY year, country, product WITH ROLLUP;',
          'SELECT `year`, `country`, `product`, SUM(`profit`) AS `profit` FROM `sales` GROUP BY `year`, `country`, `product` WITH ROLLUP'
        ]
      },
      {
        title: 'character set quoted ident',
        sql: [
          `CREATE TABLE \`Table\` (
              TableID INTEGER PRIMARY KEY,
              IsAbstract BOOLEAN,
              HasOpenColumns BOOLEAN,
              HasOpenRows BOOLEAN,
              HasOpenSheets BOOLEAN,
              IsNormalised BOOLEAN,
              IsFlat BOOLEAN,
              RowGUID VARCHAR(16)
          ) CHARACTER SET 'UTF8';`,
          'CREATE TABLE `Table` (`TableID` INTEGER PRIMARY KEY, `IsAbstract` BOOLEAN, `HasOpenColumns` BOOLEAN, `HasOpenRows` BOOLEAN, `HasOpenSheets` BOOLEAN, `IsNormalised` BOOLEAN, `IsFlat` BOOLEAN, `RowGUID` VARCHAR(16)) CHARACTER SET \'UTF8\''
        ]
      },
      {
        title: 'collate',
        sql: [
          'select * from test order by id COLLATE utf8mb4_unicode_ci',
          'SELECT * FROM `test` ORDER BY `id` COLLATE utf8mb4_unicode_ci ASC'
        ]
      },
      {
        title: 'collate with symbol and value',
        sql: [
          'select * from test where id COLLATE utf8mb4_unicode_ci = abc',
          'SELECT * FROM `test` WHERE `id` COLLATE utf8mb4_unicode_ci = `abc`'
        ]
      },
      {
        title: 'explain stmt',
        sql: [
          'EXPLAIN SELECT * FROM incidents where id > 10 and is_delete = 0',
          'EXPLAIN SELECT * FROM `incidents` WHERE `id` > 10 AND `is_delete` = 0'
        ]
      },
      {
        title: 'column options order',
        sql: [
          "alter table a modify column b VARCHAR(200) GENERATED ALWAYS AS (json_unquote(json_extract(`json`, '$.b'))) STORED COMMENT 'some comment'",
          "ALTER TABLE `a` MODIFY COLUMN `b` VARCHAR(200) GENERATED ALWAYS AS (json_unquote(json_extract(`json`, '$.b'))) STORED COMMENT 'some comment'"
        ]
      },
      {
        title: 'function name can be wrapped with brackets only',
        sql: [
          `insert into \`test\` (\`t1\`,\`t2\`,\`t3\`,\`t4\`,\`t5\`) values
            (0,1,334,'21.42','   '),
            (0,1,335,'23.lua',' select(\\'#\\', ...)'),
            (0,1,334,'21.42','   ');`,
          "INSERT INTO `test` (t1, t2, t3, t4, t5) VALUES (0,1,334,'21.42','   '), (0,1,335,'23.lua',' select(\\'#\\', ...)'), (0,1,334,'21.42','   ')"
        ]
      },
      {
        title: 'from table alias in parentheses',
        sql: [
          "SELECT DISTINCT `pv`.`text` as product_page_text, `pv`.`lp_url`, `pp`.`short_label` as product_item_text, `pp`.`id` as promoid, `pv`.`id` as visibility_id, `pp`.`tnc` FROM (`product_promotion` pp) JOIN `promotion_visibility` pv ON `pv`.`promotion_id`=`pp`.`id` WHERE `pv`.`property` = 'app_product_page_text' AND `pp`.`start_date` < 1724305037 AND `pp`.`end_date` > 1724305037 AND `pv`.`is_active` = 1 AND `pp`.`is_active` = 1 AND `pp`.`id` IN ('5725,8560') ORDER BY `pp`.`priority` DESC",
          "SELECT DISTINCT `pv`.`text` AS `product_page_text`, `pv`.`lp_url`, `pp`.`short_label` AS `product_item_text`, `pp`.`id` AS `promoid`, `pv`.`id` AS `visibility_id`, `pp`.`tnc` FROM (`product_promotion` AS `pp`) INNER JOIN `promotion_visibility` AS `pv` ON `pv`.`promotion_id` = `pp`.`id` WHERE `pv`.`property` = 'app_product_page_text' AND `pp`.`start_date` < 1724305037 AND `pp`.`end_date` > 1724305037 AND `pv`.`is_active` = 1 AND `pp`.`is_active` = 1 AND `pp`.`id` IN ('5725,8560') ORDER BY `pp`.`priority` DESC",
        ]
      },
      {
        title: 'text data type with length',
        sql: [
          'CREATE TABLE `ys_map_info` (`detail` TEXT(65535));',
          'CREATE TABLE `ys_map_info` (`detail` TEXT(65535))'
        ]
      },
      {
        title: 'convert to signed or unsigned',
        sql: [
          "SELECT * FROM `foo` WHERE CONVERT(REPLACE(id, '123', ''), SIGNED) > 0",
          "SELECT * FROM `foo` WHERE CONVERT(REPLACE(`id`, '123', ''), SIGNED) > 0",
        ]
      },
      {
        title: 'convert additive expr',
        sql: [
          'select convert(a-b,DECIMAL(10,2)) as a from test',
          'SELECT CONVERT(`a` - `b`, DECIMAL(10, 2)) AS `a` FROM `test`'
        ]
      },
      {
        title: 'bit data type',
        sql: [
          'CREATE TABLE visits (done bit);',
          'CREATE TABLE `visits` (`done` BIT)'
        ]
      },
      {
        title: 'column name start with digit',
        sql: [
          'select 4k_pic from table1',
          'SELECT `4k_pic` FROM `table1`'
        ]
      },
      {
        title: 'create table not null position',
        sql: [
          `create table \`d\` (
              \`id\` int (11) primary key auto_increment not null,
              \`d_name\` varchar(15) not null,
              \`d_id\` int(11) generated always as (cast(trim(d_name) as signed) ) virtual not null
          );`,
          'CREATE TABLE `d` (`id` INT(11) NOT NULL AUTO_INCREMENT PRIMARY KEY, `d_name` VARCHAR(15) NOT NULL, `d_id` INT(11) GENERATED ALWAYS AS (CAST(TRIM(`d_name`) AS SIGNED)) VIRTUAL NOT NULL)'
        ]
      },
      {
        title: 'lateral derived tables',
        sql: [
          'SELECT * FROM table1, LATERAL (SELECT * FROM table2 WHERE table2.id = table1.id) AS subquery',
          'SELECT * FROM `table1`, LATERAL (SELECT * FROM `table2` WHERE `table2`.`id` = `table1`.`id`) AS `subquery`'
        ]
      },
      {
        title: 'collate expression with column',
        sql: [
          'SELECT users.id FROM users LEFT JOIN orders ON users.id COLLATE utf8mb4_general_ci = orders.user_id;',
          'SELECT `users`.`id` FROM `users` LEFT JOIN `orders` ON `users`.`id` COLLATE utf8mb4_general_ci = `orders`.`user_id`',
        ]
      },
      {
        title: 'trim expr from',
        sql: [
          `create table \`table1\` (
              \`id\` int primary key not null,
              \`data\` varchar(255) not null,
              \`removed_id\` varchar(55) GENERATED ALWAYS AS (
                    trim(
                        trailing concat('.',substring_index(\`data\`,'.',-(3)))
                        from
                        trim(leading concat(substring_index(\`data\`,'.',3),'.') from \`data\`)
                    )
                ) STORED
          );`,
          "CREATE TABLE `table1` (`id` INT NOT NULL PRIMARY KEY, `data` VARCHAR(255) NOT NULL, `removed_id` VARCHAR(55) GENERATED ALWAYS AS (TRIM(TRAILING concat('.', substring_index(`data`, '.', -(3))) FROM TRIM(LEADING concat(substring_index(`data`, '.', 3), '.') FROM `data`))) STORED)"
        ]
      },
      {
        title: 'table ref list with join after parentheses',
        sql: [
          'select * from (`table`, `table2` as `t2`, `jacob` as `jacobian`) left join`table3` as `t3` on`t2`.`id` = `t3`.`table2_id`',
          'SELECT * FROM (`table`, `table2` AS `t2`, `jacob` AS `jacobian`) LEFT JOIN `table3` AS `t3` ON `t2`.`id` = `t3`.`table2_id`'
        ]
      },
      {
        title: 'newline in string',
        sql: [
          `SELECT "asd
          "`,
          `SELECT "asd
          "`
        ]
      },
      {
        title: 'join using quoted ident',
        sql: [
          `SELECT * FROM employees
            inner join salaries using (emp_no)
          order by emp_no desc;

          SELECT * FROM \`employees\`
          INNER JOIN \`salaries\` USING (\`emp_no\`)
          ORDER BY \`emp_no\` DESC;`,
          'SELECT * FROM `employees` INNER JOIN `salaries` USING (emp_no) ORDER BY `emp_no` DESC ; SELECT * FROM `employees` INNER JOIN `salaries` USING (`emp_no`) ORDER BY `emp_no` DESC'
        ]
      },
      {
        titel: 'alter table truncate partiton',
        sql: [
          'ALTER TABLE test_table TRUNCATE PARTITION p202503,p202504;',
          'ALTER TABLE `test_table` TRUNCATE PARTITION `p202503`, `p202504`'
        ]
      },
      {
        title: 'transaction stmt',
        sql: [
          'start transaction',
          'START TRANSACTION'
        ]
      },
      {
        title: 'keyword in database and table name',
        sql: [
          'SELECT * FROM system.tables;',
          'SELECT * FROM `system`.`tables`'
        ]
      },
      {
        title: 'interval expr with parentheses',
        sql: [
          'SELECT * FROM T WHERE date BETWEEN start AND start + INTERVAL (duration + 1) DAY',
          'SELECT * FROM `T` WHERE `date` BETWEEN `start` AND `start` + INTERVAL (`duration` + 1) DAY'
        ]
      },
      {
        title: 'join using clause',
        sql: [
          'SELECT * FROM A JOIN (B JOIN C USING (x)) USING (y)',
          'SELECT * FROM `A` INNER JOIN (`B` INNER JOIN `C` USING (x)) USING (y)'
        ]
      },
      {
        title: 'join on clause',
        sql: [
          'SELECT * FROM A JOIN (B JOIN C ON B.x = C.x) ON A.y = C.y',
          'SELECT * FROM `A` INNER JOIN (`B` INNER JOIN `C` ON `B`.`x` = `C`.`x`) ON `A`.`y` = `C`.`y`'
        ]
      },
      {
        title: 'arithmetic and in expr',
        sql: [
          'SELECT * FROM T1 WHERE a = b IN (SELECT flag FROM T2)',
          'SELECT * FROM `T1` WHERE `a` = `b` IN (SELECT `flag` FROM `T2`)'
        ]
      },
      {
        title: 'with cte recursive',
        sql: [
          `WITH RECURSIVE
          T AS (
              SELECT 'foo'
          ),
          U AS (
              SELECT 'bar'
          )
          SELECT * FROM T, U`,
          "WITH RECURSIVE `T` AS (SELECT 'foo'), `U` AS (SELECT 'bar') SELECT * FROM `T`, `U`"
        ]
      },
      {
        title: 'xor operator',
        sql: [
          "SELECT * FROM T WHERE a LIKE 'foobar%' XOR c = d",
          "SELECT * FROM `T` WHERE `a` LIKE 'foobar%' XOR `c` = `d`"
        ]
      },
      {
        title: 'support accentuated identifiers',
        sql: [
          "SELECT crème AS brûlée FROM café WHERE théâtre = 'Molière'",
          "SELECT `crème` AS `brûlée` FROM `café` WHERE `théâtre` = 'Molière'"
        ]
      },
      {
        title: 'support accentuated identifiers',
        sql: [
          "SELECT crème AS brûlée FROM café WHERE âtre = 'Molière'",
          "SELECT `crème` AS `brûlée` FROM `café` WHERE `âtre` = 'Molière'"
        ]
      },
      {
        title: 'with clause',
        sql: [
          "WITH T AS (VALUES ROW('foobar')) SELECT * FROM T",
          "WITH `T` AS (VALUES ROW('foobar')) SELECT * FROM `T`"
        ]
      },
      {
        title: 'except clause',
        sql: [
          "SELECT * FROM T1 EXCEPT SELECT * FROM T2",
          "SELECT * FROM `T1` EXCEPT SELECT * FROM `T2`"
        ]
      },
      {
        title: 'or and expr in aggr_fun_smma',
        sql: [
          "SELECT SUM(a = 'a' AND b = 1) as foo FROM bar;",
          "SELECT SUM(`a` = 'a' AND `b` = 1) AS `foo` FROM `bar`"
        ]
      },
      {
        title: 'select * with no space between * and select',
        sql: [
          "SELECT* FROM T1",
          "SELECT * FROM `T1`"
        ]
      },
      {
        title: 'null safe equal operator',
        sql: [
          "SELECT * FROM T1 WHERE a <=> b",
          "SELECT * FROM `T1` WHERE `a` <=> `b`"
        ]
      },
      {
        title: 'null safe equal operator with null',
        sql: [
          "SELECT * FROM T1 WHERE a <=> NULL",
          "SELECT * FROM `T1` WHERE `a` <=> NULL"
        ]
      },
    ]
    const MYSQL_84_SQL_LIST = [
      {
        // MySQL grammar returns every ADD PARTITION name as {type:'default'}, quoted input or not,
        // so the name carries no quoting information: the printer writes it backticked (MySQL 8.4
        // accepts that, and it reparses to the identical AST). MariaDB keeps its own print, so the
        // two dialects cannot share one expectation here — see MARIADB_ONLY_SQL_LIST.
        title: 'alter table add partition',
        sql: [
          'ALTER TABLE test_table ADD PARTITION (PARTITION p202503 VALUES LESS THAN (20250301), PARTITION p202504 VALUES LESS THAN (20250401));',
          'ALTER TABLE `test_table` ADD PARTITION (PARTITION `p202503` VALUES LESS THAN (20250301), PARTITION `p202504` VALUES LESS THAN (20250401))'
        ]
      },
      {
        title: 'nested parenthesized union on the left',
        sql: [
          '(SELECT 1 UNION SELECT 2) UNION SELECT 3',
          '(SELECT 1 UNION SELECT 2) UNION SELECT 3'
        ]
      },
      {
        title: 'bare LOCALTIME, LOCALTIMESTAMP and CURRENT_USER',
        sql: [
          'SELECT LOCALTIME, LOCALTIMESTAMP, CURRENT_USER',
          'SELECT LOCALTIME, LOCALTIMESTAMP, CURRENT_USER'
        ]
      },
      {
        title: 'substring with FROM',
        sql: [
          "SELECT SUBSTRING('abc' FROM 2)",
          "SELECT SUBSTRING('abc' FROM 2)"
        ]
      },
      {
        title: 'substring with FROM and FOR',
        sql: [
          "SELECT SUBSTRING('abc' FROM 2 FOR 1)",
          "SELECT SUBSTRING('abc' FROM 2 FOR 1)"
        ]
      },
      {
        title: 'is unknown and is not unknown',
        sql: [
          'SELECT a IS UNKNOWN, a IS NOT UNKNOWN FROM t',
          'SELECT `a` IS UNKNOWN, `a` IS NOT UNKNOWN FROM `t`'
        ]
      }
    ]
    const MYSQL_ONLY_SQL_LIST = [
      {
        title: 'like pattern',
        sql: [
          `SELECT
          *
        FROM
          test
        WHERE
          name LIKE ? COLLATE utf8mb4_general_ci`,
          'SELECT * FROM `test` WHERE `name` LIKE ?'
        ]
      },
      {
        title: 'assign with alias',
        sql: [
          'SELECT T2.id FROM ( SELECT @r AS _id, (SELECT @r := parent_id FROM product_category WHERE id = _id AND is_active = 1) AS parent_id, @l := @l + 1 AS lvl FROM (SELECT @r := ?, @l := 0) vars, product_category h WHERE @r <> 0) T1 JOIN product_category T2 ON T1._id = T2.id ORDER BY T1.lvl DESC;',
          'SELECT `T2`.`id` FROM (SELECT @r AS `_id`, (SELECT @r := `parent_id` FROM `product_category` WHERE `id` = `_id` AND `is_active` = 1) AS `parent_id`, @l := @l + 1 AS `lvl` FROM (SELECT @r := ?, @l := 0) AS `vars`, `product_category` AS `h` WHERE @r <> 0) AS `T1` INNER JOIN `product_category` AS `T2` ON `T1`.`_id` = `T2`.`id` ORDER BY `T1`.`lvl` DESC',
        ]
      },
    ]
    MYSQL_ONLY_SQL_LIST.forEach(sqlInfo => {
      const { title, sql } = sqlInfo
      it(`should support ${title}`, () => {
        expect(getParsedSql(sql[0])).to.equal(sql[1])
      })
    })
    // Named :param placeholders are not MySQL syntax, but the mariadb grammar still accepts them.
    const MARIADB_ONLY_SQL_LIST = [
      {
        // MariaDB's own ADD PARTITION print, pinned separately from the MySQL case above: an
        // unquoted name stays unquoted and reparses to the same AST (round-trip stable).
        title: 'alter table add partition',
        sql: [
          'ALTER TABLE test_table ADD PARTITION (PARTITION p202503 VALUES LESS THAN (20250301), PARTITION p202504 VALUES LESS THAN (20250401));',
          'ALTER TABLE `test_table` ADD PARTITION (PARTITION p202503 VALUES LESS THAN (20250301), PARTITION p202504 VALUES LESS THAN (20250401))'
        ]
      },
      {
        title: 'like pattern',
        sql: [
          `SELECT
          *
        FROM
          test
        WHERE
          name LIKE :pattern COLLATE utf8mb4_general_ci`,
          'SELECT * FROM `test` WHERE `name` LIKE :pattern COLLATE utf8mb4_general_ci'
        ]
      },
      {
        title: 'assign with alias',
        sql: [
          'SELECT T2.id FROM ( SELECT @r AS _id, (SELECT @r := parent_id FROM product_category WHERE id = _id AND is_active = 1) AS parent_id, @l := @l + 1 AS lvl FROM (SELECT @r := :catId, @l := 0) vars, product_category h WHERE @r <> 0) T1 JOIN product_category T2 ON T1._id = T2.id ORDER BY T1.lvl DESC;',
          'SELECT `T2`.`id` FROM (SELECT @r AS `_id`, (SELECT @r := `parent_id` FROM `product_category` WHERE `id` = `_id` AND `is_active` = 1) AS `parent_id`, @l := @l + 1 AS `lvl` FROM (SELECT @r := :catId, @l := 0) AS `vars`, `product_category` AS `h` WHERE @r <> 0) AS `T1` INNER JOIN `product_category` AS `T2` ON `T1`.`_id` = `T2`.`id` ORDER BY `T1`.`lvl` DESC',
        ]
      },
    ]
    MARIADB_ONLY_SQL_LIST.forEach(sqlInfo => {
      const { title, sql } = sqlInfo
      it(`should support ${title} in mariadb`, () => {
        expect(getParsedSql(sql[0], mariadb)).to.equal(sql[1])
      })
    })
    MYSQL_84_SQL_LIST.forEach(sqlInfo => {
      const { title, sql } = sqlInfo
      it(`should support ${title}`, () => {
        expect(getParsedSql(sql[0])).to.equal(sql[1])
      })
    })
    SQL_LIST.forEach(sqlInfo => {
      const { title, sql } = sqlInfo
      it(`should support ${title}`, () => {
        expect(getParsedSql(sql[0])).to.equal(sql[1])
      })
      it(`should support ${title} in mariadb`, () => {
        expect(getParsedSql(sql[0], mariadb)).to.equal(sql[1])
      })
    })

    it('should throw error when args is not right', () => {
      let sql = `select convert(json_unquote(json_extract('{"thing": "252"}', "$.thing")));`
      expect(parser.astify.bind(parser, sql)).to.throw('Expected "!=", "#", "&", "&&", ",", "--", "->", "->>", "/*", "<<", "<=", "<=>", "<>", ">", ">=", ">>", "AND", "BETWEEN", "COLLATE", "IN", "IS", "LIKE", "MEMBER", "NOT", "OR", "OVER", "REGEXP", "RLIKE", "SOUNDS", "USING", "XOR", "^", "div", "mod", "|", "||", [ \\t\\n\\r], [%*/], [+\\-], [<-=], or [\\^|] but ")" found.')
      expect(parser.astify.bind(parser, 'select convert("");')).to.throw('Expected "!=", "#", "&", "&&", ",", "--", "->", "->>", "/*", "<<", "<=", "<=>", "<>", ">", ">=", ">>", "AND", "BETWEEN", "COLLATE", "IN", "IS", "LIKE", "MEMBER", "NOT", "OR", "REGEXP", "RLIKE", "SOUNDS", "USING", "XOR", "^", "div", "mod", "|", "||", [ \\t\\n\\r], [%*/], [+\\-], [<-=], or [\\^|] but ")" found.')
      sql = 'SELECT AVG(Quantity,age) FROM table1;'
      expect(parser.astify.bind(parser, sql)).to.throw(/Expected .*but "," found\./)
    })

    it('should join multiple table with comma', () => {
      const sql = 'SELECT * FROM t1 INNER JOIN t2 ON t1.id = t2.id, t3 AS tbl'
      let ast = parser.astify(sql)
      const tbl = { db: null, table: 't3', as: 'tbl' }
      const backSQL = 'SELECT * FROM `t1` INNER JOIN `t2` ON `t1`.`id` = `t2`.`id`, `t3` AS `tbl`'
      expect(ast.from[2]).to.be.eql(tbl)
      expect(parser.sqlify(ast)).to.be.equal(backSQL)
      ast = parser.astify(sql, mariadb)
      expect(ast.from[2]).to.be.eql(tbl)
      expect(parser.sqlify(ast, mariadb)).to.be.equal(backSQL)
    })

    it('should have spaces between keywords', () => {
      const sql = 'CREATE TABLE `foo` (`id` int UNIQUEKEYONUPDATECASCADE)'
      expect(parser.astify.bind(parser, sql)).to.throw('Expected "#", ")", ",", "--", "/*", "AS", "AUTO_INCREMENT", "CHARACTER", "CHECK", "COLLATE", "COLUMN_FORMAT", "COMMENT", "CONSTRAINT", "DEFAULT", "GENERATED", "INVISIBLE", "KEY", "NOT NULL", "NULL", "PRIMARY", "REFERENCES", "SRID", "STORAGE", "UNIQUE", "VISIBLE", or [ \\t\\n\\r] but "O" found.')
      expect(parser.astify.bind(parser, sql, mariadb)).to.throw('Expected "#", ")", ",", "--", "/*", "AUTO_INCREMENT", "CHARACTER", "CHECK", "COLLATE", "COLUMN_FORMAT", "COMMENT", "CONSTRAINT", "DEFAULT", "KEY", "NOT NULL", "NULL", "PRIMARY", "REFERENCES", "STORAGE", "UNIQUE", or [ \\t\\n\\r] but "O" found.')
    })

    describe('column clause', () => {
      it('should support fulltext search', () => {
        const sqlList = [
          'SELECT MATCH (`label`) AGAINST (?) AS `score` FROM `TABLE` ORDER BY `score` DESC',
          'SELECT MATCH (`label`) AGAINST (?) AS `score`, MATCH (`id`, `name`) AGAINST (?) FROM `TABLE` ORDER BY `score` DESC',
          'SELECT `label` FROM `TABLE` WHERE MATCH (`label`) AGAINST (?) > 0 ORDER BY `label` DESC',
          'SELECT `label`, MATCH (`label`) AGAINST (?) AS `score` FROM `TABLE` ORDER BY `score` DESC',
          'SELECT MATCH (`label`) AGAINST (?) AS `score` FROM `TABLE` WHERE MATCH (`label`) AGAINST (?) > 0 ORDER BY `score` DESC',
          'SELECT `label`, MATCH (`label`) AGAINST (?) AS `score` FROM `TABLE` WHERE MATCH (`label`) AGAINST (?) > 0 ORDER BY `score` DESC',
          'SELECT `label` FROM `TABLE` ORDER BY MATCH (`label`) AGAINST (?) DESC',
          'SELECT MATCH (`label`) AGAINST (? IN BOOLEAN MODE) AS `score` FROM `TABLE` ORDER BY `score` DESC',
          'SELECT `label` FROM `TABLE` WHERE MATCH (`label`) AGAINST (? IN BOOLEAN MODE) > 0 ORDER BY `label` DESC',
          'SELECT `label`, MATCH (`label`) AGAINST (? IN BOOLEAN MODE) AS `score` FROM `TABLE` ORDER BY `score` DESC',
          'SELECT MATCH (`label`) AGAINST (? IN BOOLEAN MODE) AS `score` FROM `TABLE` WHERE MATCH (`label`) AGAINST (? IN BOOLEAN MODE) > 0 ORDER BY `score` DESC',
          'SELECT `label`, MATCH (`label`) AGAINST (? IN BOOLEAN MODE) AS `score` FROM `TABLE` WHERE MATCH (`label`) AGAINST (? IN BOOLEAN MODE) > 0 ORDER BY `score` DESC',
          'SELECT `label` FROM `TABLE` ORDER BY MATCH (`label`) AGAINST (? IN BOOLEAN MODE) DESC',
          'SELECT MATCH (`label`) AGAINST (? IN NATURAL LANGUAGE MODE) AS `score` FROM `TABLE` ORDER BY `score` DESC',
          'SELECT `label` FROM `TABLE` WHERE MATCH (`label`) AGAINST (? IN NATURAL LANGUAGE MODE) > 0 ORDER BY `label` DESC',
          'SELECT `label`, MATCH (`label`) AGAINST (? IN NATURAL LANGUAGE MODE) AS `score` FROM `TABLE` ORDER BY `score` DESC',
          'SELECT MATCH (`label`) AGAINST (? IN NATURAL LANGUAGE MODE) AS `score` FROM `TABLE` WHERE MATCH (`label`) AGAINST (? IN NATURAL LANGUAGE MODE) > 0 ORDER BY `score` DESC',
          'SELECT `label`, MATCH (`label`) AGAINST (? IN NATURAL LANGUAGE MODE) AS `score` FROM `TABLE` WHERE MATCH (`label`) AGAINST (? IN NATURAL LANGUAGE MODE) > 0 ORDER BY `score` DESC',
          'SELECT `label` FROM `TABLE` ORDER BY MATCH (`label`) AGAINST (? IN NATURAL LANGUAGE MODE) DESC',
          'SELECT MATCH (`label`) AGAINST (? IN NATURAL LANGUAGE MODE WITH QUERY EXPANSION) AS `score` FROM `TABLE` ORDER BY `score` DESC',
          'SELECT `label` FROM `TABLE` WHERE MATCH (`label`) AGAINST (? IN NATURAL LANGUAGE MODE WITH QUERY EXPANSION) > 0 ORDER BY `label` DESC',
          'SELECT `label`, MATCH (`label`) AGAINST (? IN NATURAL LANGUAGE MODE WITH QUERY EXPANSION) AS `score` FROM `TABLE` ORDER BY `score` DESC',
          'SELECT MATCH (`label`) AGAINST (? IN NATURAL LANGUAGE MODE WITH QUERY EXPANSION) AS `score` FROM `TABLE` WHERE MATCH (`label`) AGAINST (? IN NATURAL LANGUAGE MODE WITH QUERY EXPANSION) > 0 ORDER BY `score` DESC',
          'SELECT `label`, MATCH (`label`) AGAINST (? IN NATURAL LANGUAGE MODE WITH QUERY EXPANSION) AS `score` FROM `TABLE` WHERE MATCH (`label`) AGAINST (? IN NATURAL LANGUAGE MODE WITH QUERY EXPANSION) > 0 ORDER BY `score` DESC',
          'SELECT `label` FROM `TABLE` ORDER BY MATCH (`label`) AGAINST (? IN NATURAL LANGUAGE MODE WITH QUERY EXPANSION) DESC',
          'SELECT MATCH (`label`) AGAINST (? WITH QUERY EXPANSION) AS `score` FROM `TABLE` ORDER BY `score` DESC',
          'SELECT `label` FROM `TABLE` WHERE MATCH (`label`) AGAINST (? WITH QUERY EXPANSION) > 0 ORDER BY `label` DESC',
          'SELECT `label`, MATCH (`label`) AGAINST (? WITH QUERY EXPANSION) AS `score` FROM `TABLE` ORDER BY `score` DESC',
          'SELECT MATCH (`label`) AGAINST (? WITH QUERY EXPANSION) AS `score` FROM `TABLE` WHERE MATCH (`label`) AGAINST (? WITH QUERY EXPANSION) > 0 ORDER BY `score` DESC',
          'SELECT `label`, MATCH (`label`) AGAINST (? WITH QUERY EXPANSION) AS `score` FROM `TABLE` WHERE MATCH (`label`) AGAINST (? WITH QUERY EXPANSION) > 0 ORDER BY `score` DESC',
          'SELECT `label` FROM `TABLE` ORDER BY MATCH (`label`) AGAINST (? WITH QUERY EXPANSION) DESC',
        ]
        sqlList.forEach(sql => {
          expect(getParsedSql(sql)).to.equal(sql)
          expect(getParsedSql(sql, mariadb)).to.equal(sql)
        })
      })

      it('should throw error when colum is select stmt', () => {
        let sql = 'select\nselect * from test_table'
        let fun = parser.astify.bind(parser, sql)
        expect(fun).to.throw('invalid column clause with select statement')
        sql = 'select\nselect * from test_table and \nselect * from test_table2'
        fun = parser.astify.bind(parser, sql)
        expect(fun).to.throw('invalid column clause with select statement')
      })

      it('should support bit function and operators', () => {
        const sqlList = [
          'SELECT 127 | 128, 128 << 2, BIT_COUNT(15)',
          `SELECT '127' | '128', '128' << 2, BIT_COUNT('15')`,
          `SELECT X'7F' | X'80', X'80' << 2, BIT_COUNT(X'0F')`,
          `SELECT HEX(UUID_TO_BIN('6ccd780c-baba-1026-9564-5b8c656024db'))`,
          `SELECT HEX(INET6_ATON('fe80::219:d1ff:fe91:1a72'))`,
          `SELECT X'40' | X'01', b'11110001' & b'01001111'`,
          `SELECT _BINARY X'40' | X'01', b'11110001' & _BINARY b'01001111'`,
          `SELECT _BINARY X'4040404040404040' | X'0102030405060708'`,
          `SELECT 64 | 1, X'40' | X'01'`,
        ]
        sqlList.forEach(sql => {
          expect(getParsedSql(sql)).to.equal(sql)
          expect(getParsedSql(sql, mariadb)).to.equal(sql)
        })
      })
    })

    describe('into', () => {
      it('should support select into variables', () => {
        let sql = 'SELECT * INTO @myvar FROM t1;'
        let parsedSQL = 'SELECT * INTO @myvar FROM `t1`'
        expect(getParsedSql(sql)).to.equal(parsedSQL)
        expect(getParsedSql(sql, mariadb)).to.equal(parsedSQL)
        sql = 'SELECT * FROM t1 INTO @myvar FOR UPDATE;'
        parsedSQL = 'SELECT * FROM `t1` INTO @myvar FOR UPDATE'
        expect(getParsedSql(sql)).to.equal(parsedSQL)
        expect(getParsedSql(sql, mariadb)).to.equal(parsedSQL)
        sql = 'SELECT * FROM t1 FOR UPDATE INTO @myvar;'
        parsedSQL = 'SELECT * FROM `t1` FOR UPDATE INTO @myvar'
        expect(getParsedSql(sql)).to.equal(parsedSQL)
        expect(getParsedSql(sql, mariadb)).to.equal(parsedSQL)
        sql = 'SELECT id, data INTO @x, @y FROM test.t1 LIMIT 1;'
        parsedSQL = 'SELECT `id`, `data` INTO @x, @y FROM `test`.`t1` LIMIT 1'
        expect(getParsedSql(sql)).to.equal(parsedSQL)
        expect(getParsedSql(sql, mariadb)).to.equal(parsedSQL)
      })

      it('should support select into outfile', () => {
        const sql = `SELECT * FROM (VALUES ROW(1,2,3),ROW(4,5,6),ROW(7,8,9)) AS t
        INTO OUTFILE '/tmp/select-values.txt';`
        const parsedSQL = "SELECT * FROM (VALUES ROW(1,2,3), ROW(4,5,6), ROW(7,8,9)) AS `t` INTO OUTFILE '/tmp/select-values.txt'"
        expect(getParsedSql(sql)).to.equal(parsedSQL)
        expect(getParsedSql(sql, mariadb)).to.equal(parsedSQL)
      })

      it('should support select into dumpfile', () => {
        const sql = `SELECT * FROM (VALUES ROW(1,2,3),ROW(4,5,6),ROW(7,8,9)) AS t
        INTO DUMPFILE '/tmp/select-values.txt';`
        const parsedSQL = "SELECT * FROM (VALUES ROW(1,2,3), ROW(4,5,6), ROW(7,8,9)) AS `t` INTO DUMPFILE '/tmp/select-values.txt'"
        expect(getParsedSql(sql)).to.equal(parsedSQL)
        expect(getParsedSql(sql, mariadb)).to.equal(parsedSQL)
      })

      it('should return empty when into is null', () => {
        expect(selectIntoToSQL()).to.be.undefined
        expect(selectIntoToSQL({})).to.be.undefined
      })
    })
    describe('load data', () => {
      it('should support load data', () => {
        let sql = `LOAD DATA LOCAL INFILE "mycsv.csv" INTO TABLE mytable FIELDS TERMINATED BY ' ^' IGNORE 1 LINES;`
        let parsedSQL = `LOAD DATA LOCAL INFILE "mycsv.csv" INTO TABLE \`mytable\` FIELDS TERMINATED BY ' ^' IGNORE 1 LINES`
        expect(getParsedSql(sql)).to.equal(parsedSQL)
        expect(getParsedSql(sql, mariadb)).to.equal(parsedSQL)
        sql = `LOAD DATA LOW_PRIORITY LOCAL INFILE '/tmp/test.txt' REPLACE INTO TABLE test FIELDS TERMINATED BY '\t' ENCLOSED BY '' ESCAPED BY '\\' LINES TERMINATED BY '\n' STARTING BY ''`
        parsedSQL = "LOAD DATA LOW_PRIORITY LOCAL INFILE '/tmp/test.txt' REPLACE INTO TABLE `test` FIELDS TERMINATED BY '\t' ENCLOSED BY '' ESCAPED BY '\\' LINES STARTING BY '' TERMINATED BY '\n'"
        expect(getParsedSql(sql)).to.equal(parsedSQL)
        expect(getParsedSql(sql, mariadb)).to.equal(parsedSQL)
        sql = `LOAD DATA LOW_PRIORITY LOCAL INFILE '/tmp/test.txt' REPLACE INTO TABLE test FIELDS TERMINATED BY '\t' OPTIONALLY ENCLOSED BY '' ESCAPED BY '\\' IGNORE 1 LINES (column1, @var1) SET column2 = @var1/100;`
        parsedSQL = "LOAD DATA LOW_PRIORITY LOCAL INFILE '/tmp/test.txt' REPLACE INTO TABLE \`test\` FIELDS TERMINATED BY '\t' OPTIONALLY ENCLOSED BY '' ESCAPED BY '\\' IGNORE 1 LINES (`column1`, @var1) SET `column2` = @var1 / 100"
        expect(getParsedSql(sql)).to.equal(parsedSQL)
        expect(getParsedSql(sql, mariadb)).to.equal(parsedSQL)
        sql = `LOAD DATA INFILE 'file.txt' INTO TABLE t1 (column1, column2) SET column3 = CURRENT_TIMESTAMP;`
        parsedSQL = "LOAD DATA INFILE 'file.txt' INTO TABLE `t1` (`column1`, `column2`) SET `column3` = CURRENT_TIMESTAMP"
        expect(getParsedSql(sql)).to.equal(parsedSQL)
        expect(getParsedSql(sql, mariadb)).to.equal(parsedSQL)
      })
    })

    describe('mysql 8.4 parser gaps', () => {
      const cases = [
        ['SELECT (@y := 2) + 1', 'SELECT (@y := 2) + 1'],
        ['SELECT @x := 5', 'SELECT @x := 5'],
        ["SELECT {d '2020-01-02'}", "SELECT DATE '2020-01-02'"],
        ["SELECT {ts '2020-01-02 10:00:00'}", "SELECT TIMESTAMP '2020-01-02 10:00:00'"],
        ['SELECT 0b101', "SELECT b'101'"],
        ['INSERT INTO c (id, b) VALUES (2, -9223372036854775808)', 'INSERT INTO `c` (id, b) VALUES (2,-9223372036854775808)'],
        ['UPDATE t SET db.t.col = 1', 'UPDATE `t` SET `db`.`t`.`col` = 1'],
        ['SELECT STD(x) FROM t', 'SELECT STD(`x`) FROM `t`'],
        ['SELECT VARIANCE(x) FROM t', 'SELECT VARIANCE(`x`) FROM `t`'],
        ['SET NAMES utf8mb4 COLLATE utf8mb4_bin', 'SET NAMES `utf8mb4` COLLATE `utf8mb4_bin`'],
        ["SELECT 'a' 'b'", "SELECT 'ab'"],
        ['SELECT x SOUNDS LIKE y', 'SELECT `x` SOUNDS LIKE `y`'],
        ['ALTER TABLE t ADD COLUMN (a INT, b INT)', 'ALTER TABLE `t` ADD COLUMN (`a` INT, `b` INT)'],
        ['ALTER TABLE t ALTER COLUMN c SET DEFAULT 1', 'ALTER TABLE `t` ALTER COLUMN `c` SET DEFAULT 1'],
        ['ALTER TABLE t ALTER INDEX i INVISIBLE', 'ALTER TABLE `t` ALTER INDEX `i` INVISIBLE'],
        ['ALTER TABLE t CONVERT TO CHARACTER SET utf8mb4', 'ALTER TABLE `t` CONVERT TO CHARACTER SET `utf8mb4`'],
        ['ALTER TABLE t ORDER BY c', 'ALTER TABLE `t` ORDER BY `c`'],
        ['ALTER TABLE t FORCE', 'ALTER TABLE `t` FORCE'],
        ['ALTER TABLE t DISABLE KEYS', 'ALTER TABLE `t` DISABLE KEYS'],
        ['SHOW FULL TABLES', 'SHOW FULL TABLES'],
        ["SHOW TABLES LIKE 'x'", "SHOW TABLES LIKE 'x'"],
        ['DROP TABLE t RESTRICT', 'DROP TABLE `t` RESTRICT'],
        ['DELETE FROM t USING t JOIN u ON t.id = u.id', 'DELETE FROM `t` USING `t` INNER JOIN `u` ON `t`.`id` = `u`.`id`'],
        ['INSERT LOW_PRIORITY INTO t (a) VALUES (1)', 'INSERT LOW_PRIORITY INTO `t` (a) VALUES (1)'],
        ['INSERT INTO t (a) VALUES (1) AS r ON DUPLICATE KEY UPDATE a = r.a', 'INSERT INTO `t` (a) VALUES (1) AS `r` ON DUPLICATE KEY UPDATE `a` = `r`.`a`'],
        ['SELECT ALL a FROM t', 'SELECT ALL `a` FROM `t`'],
        ['SELECT a FROM t FOR SHARE', 'SELECT `a` FROM `t` FOR SHARE'],
        ['SELECT * FROM t USE INDEX (i)', 'SELECT * FROM `t` USE INDEX (`i`)'],
        ['START TRANSACTION WITH CONSISTENT SNAPSHOT', 'START TRANSACTION WITH CONSISTENT SNAPSHOT'],
        ['SAVEPOINT s1', 'SAVEPOINT `s1`'],
        ['ROLLBACK TO SAVEPOINT s1', 'ROLLBACK TO SAVEPOINT `s1`'],
        ['COMMIT WORK', 'COMMIT WORK'],
        ['SELECT CAST(x AS NCHAR(10))', 'SELECT CAST(`x` AS NCHAR(10))'],
        ['CREATE TABLE t (a DEC(10,2))', 'CREATE TABLE `t` (`a` DEC(10, 2))'],
        ['CREATE TABLE t (a INT INVISIBLE)', 'CREATE TABLE `t` (`a` INT INVISIBLE)'],
        ['TABLE t', 'SELECT * FROM `t`'],
        ['VALUES ROW(1,2)', 'VALUES ROW(1,2)'],
        ['INSERT INTO t (a) VALUES (DEFAULT)', 'INSERT INTO `t` (a) VALUES (DEFAULT)'],
        ['INSERT INTO t SET a = DEFAULT', 'INSERT INTO `t` SET `a` = DEFAULT'],
        ['UPDATE t SET a = DEFAULT', 'UPDATE `t` SET `a` = DEFAULT'],
        ['INSERT INTO t VALUE (1)', 'INSERT INTO `t` VALUES (1)'],
        ['REPLACE LOW_PRIORITY INTO t (a) VALUES (1)', 'REPLACE LOW_PRIORITY INTO `t` (a) VALUES (1)'],
        ['REPLACE DELAYED INTO t (a) VALUES (1)', 'REPLACE DELAYED INTO `t` (a) VALUES (1)'],
        ['UPDATE LOW_PRIORITY t SET a = 1', 'UPDATE LOW_PRIORITY `t` SET `a` = 1'],
        ['DELETE QUICK FROM t WHERE a = 1', 'DELETE QUICK FROM `t` WHERE `a` = 1'],
        ['DELETE IGNORE FROM t WHERE a = 1', 'DELETE IGNORE FROM `t` WHERE `a` = 1'],
        ['SET @@session.time_zone = DEFAULT', 'SET @@session.time_zone = DEFAULT'],
        ['SET TRANSACTION ISOLATION LEVEL READ COMMITTED', 'SET TRANSACTION ISOLATION LEVEL READ COMMITTED'],
        ['SET SESSION TRANSACTION READ WRITE', 'SET SESSION TRANSACTION READ WRITE'],
        ['DROP TEMPORARY TABLE t', 'DROP TEMPORARY TABLE `t`'],
        ['SHOW WARNINGS', 'SHOW WARNINGS'],
        ["SHOW VARIABLES LIKE 'x'", "SHOW VARIABLES LIKE 'x'"],
        ["SHOW SESSION VARIABLES LIKE 'x'", "SHOW SESSION VARIABLES LIKE 'x'"],
        ['SHOW CREATE DATABASE d', 'SHOW CREATE DATABASE `d`'],
        ["SHOW TABLE STATUS LIKE 't'", "SHOW TABLE STATUS LIKE 't'"],
        ['SHOW FIELDS FROM t', 'SHOW COLUMNS FROM `t`'],
        ['SHOW FULL COLUMNS FROM t', 'SHOW FULL COLUMNS FROM `t`'],
        ['DESC t col', 'DESC `t` `col`'],
        ["DESC t 'pat%'", "DESC `t` 'pat%'"],
        ['INSERT HIGH_PRIORITY IGNORE INTO t (a) VALUES (1)', 'INSERT HIGH_PRIORITY IGNORE INTO `t` (a) VALUES (1)'],
        ['INSERT DELAYED INTO t (a) VALUES (1)', 'INSERT DELAYED INTO `t` (a) VALUES (1)'],
        ['SELECT HIGH_PRIORITY a FROM t', 'SELECT HIGH_PRIORITY `a` FROM `t`'],
        ['SELECT STRAIGHT_JOIN a FROM t', 'SELECT STRAIGHT_JOIN `a` FROM `t`'],
        ['SELECT DISTINCTROW a FROM t', 'SELECT DISTINCTROW `a` FROM `t`'],
        ['SELECT a FROM t LOCK IN SHARE MODE', 'SELECT `a` FROM `t` LOCK IN SHARE MODE'],
        ['SELECT * FROM t FORCE INDEX (i)', 'SELECT * FROM `t` FORCE INDEX (`i`)'],
        ['SELECT * FROM t IGNORE INDEX (i)', 'SELECT * FROM `t` IGNORE INDEX (`i`)'],
        ['CREATE TABLE t (a NCHAR(10), b NVARCHAR(20))', 'CREATE TABLE `t` (`a` NCHAR(10), `b` NVARCHAR(20))'],
        ['ALTER TABLE t ENABLE KEYS', 'ALTER TABLE `t` ENABLE KEYS'],
        ['SELECT POSITION(\'a\' IN \'abc\')', 'SELECT POSITION(\'a\' IN \'abc\')'],
        ['SELECT POSITION(col IN s) FROM t', 'SELECT POSITION(`col` IN `s`) FROM `t`'],
        ['SELECT POSITION(\'z\' IN \'abc\') + 1', 'SELECT POSITION(\'z\' IN \'abc\') + 1'],
        ['EXPLAIN tbl', 'EXPLAIN `tbl`'],
        ["SHOW CHARSET LIKE 'u%'", "SHOW CHARSET LIKE 'u%'"],
        ['SHOW SCHEMAS', 'SHOW SCHEMAS'],
        ["SHOW SCHEMAS LIKE 'a%'", "SHOW SCHEMAS LIKE 'a%'"],
        ['SHOW CREATE SCHEMA db', 'SHOW CREATE SCHEMA `db`'],
        ['SHOW CREATE DATABASE IF NOT EXISTS db', 'SHOW CREATE DATABASE IF NOT EXISTS `db`'],
        ['SHOW CREATE DATABASE `my db`', 'SHOW CREATE DATABASE `my db`'],
        ["SHOW COLUMNS FROM tbl LIKE 'p'", "SHOW COLUMNS FROM `tbl` LIKE 'p'"],
        ["SHOW COLUMNS FROM tbl WHERE Field = 'a'", "SHOW COLUMNS FROM `tbl` WHERE `Field` = 'a'"],
        ["SELECT 'a' LIKE 'a' ESCAPE NULL", "SELECT 'a' LIKE 'a' ESCAPE NULL"],
        ['SELECT * FROM (SELECT 1, 2) AS d(x, y)', 'SELECT * FROM (SELECT 1, 2) AS `d` (`x`, `y`)'],
        ['SELECT * FROM t, LATERAL (SELECT 1) AS d(x)', 'SELECT * FROM `t`, LATERAL (SELECT 1) AS `d` (`x`)'],
        ['SELECT SUM(a) OVER (w ORDER BY id) FROM t WINDOW w AS (PARTITION BY x)', 'SELECT SUM(`a`) OVER (w ORDER BY `id` ASC) FROM `t` WINDOW w AS (PARTITION BY `x`)'],
        ['SELECT a FROM t WINDOW w AS (ORDER BY id) ORDER BY 1 DESC LIMIT 2', 'SELECT `a` FROM `t` WINDOW w AS (ORDER BY `id` ASC) ORDER BY 1 DESC LIMIT 2'],
        ['DROP TEMPORARY TABLE t1', 'DROP TEMPORARY TABLE `t1`'],
      ]
      cases.forEach(([sql, parsedSQL]) => {
        it(`should parse ${sql}`, () => {
          expect(getParsedSql(sql)).to.equal(parsedSQL)
        })
      })

      it('should store the trailing ORDER BY after WINDOW in orderby', () => {
        const ast = parser.astify('SELECT a FROM t WINDOW w AS (ORDER BY id) ORDER BY 1 DESC')
        expect(ast.orderby).to.have.length(1)
        expect(ast._orderby).to.equal(undefined)
      })

      it('should keep the show columns pattern in expr', () => {
        const ast = parser.astify("SHOW COLUMNS FROM tbl LIKE 'p'")
        expect(ast.expr.op).to.equal('LIKE')
      })

      it('should store derived table column aliases', () => {
        const ast = parser.astify('SELECT * FROM (SELECT 1, 2) AS d(x, y)')
        expect(ast.from[0].column_aliases).to.eql(['x', 'y'])
      })

      it('should store the window base name', () => {
        const ast = parser.astify('SELECT SUM(a) OVER (w ORDER BY id) FROM t')
        expect(ast.columns[0].expr.over.as_window_specification.window_specification.name).to.equal('w')
      })
    })

    describe('mysql 8.4 window frames', () => {
      const frame = sql => parser.astify(sql, { database: 'mysql' }).columns[0].expr.over.as_window_specification.window_specification.window_frame_clause
      const roundTrip = (frameSql) => {
        const sql = `SELECT SUM(x) OVER (ORDER BY o ${frameSql}) FROM t`
        return getParsedSql(sql)
      }

      it('RANGE frames parse and round-trip', () => {
        expect(frame('SELECT SUM(x) OVER (ORDER BY o RANGE 2 PRECEDING) FROM t').type).to.equal('range')
        ;[
          'RANGE 2 PRECEDING',
          'RANGE UNBOUNDED PRECEDING',
          'RANGE CURRENT ROW',
          'RANGE BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW',
          'RANGE BETWEEN 1 PRECEDING AND 1 FOLLOWING',
          'ROWS BETWEEN 1 FOLLOWING AND UNBOUNDED FOLLOWING',
        ].forEach(f => {
          expect(roundTrip(f)).to.equal(`SELECT SUM(\`x\`) OVER (ORDER BY \`o\` ASC ${f}) FROM \`t\``)
        })
      })

      it('RANGE frames accept INTERVAL bounds', () => {
        const f = frame('SELECT SUM(x) OVER (ORDER BY o RANGE INTERVAL 1 DAY PRECEDING) FROM t')
        expect(f.type).to.equal('range')
        expect(f.expr.type).to.equal('interval')
        expect(f.expr.unit).to.equal('day')
        expect(f.expr.suffix.value).to.equal('PRECEDING')
        ;[
          'RANGE INTERVAL 1 DAY PRECEDING',
          'RANGE BETWEEN INTERVAL 1 DAY PRECEDING AND INTERVAL 2 HOUR FOLLOWING',
          'RANGE BETWEEN INTERVAL 1 DAY PRECEDING AND CURRENT ROW',
        ].forEach(fr => {
          expect(roundTrip(fr)).to.equal(`SELECT SUM(\`x\`) OVER (ORDER BY \`o\` ASC ${fr}) FROM \`t\``)
        })
      })

      it('GROUPS frames and bare FOLLOWING are rejected', () => {
        expect(() => parser.astify('SELECT SUM(x) OVER (ORDER BY o GROUPS 1 PRECEDING) FROM t', { database: 'mysql' })).to.throw()
        expect(() => parser.astify('SELECT SUM(x) OVER (ORDER BY o ROWS 1 FOLLOWING) FROM t', { database: 'mysql' })).to.throw()
      })
    })

    describe('mysql 8.4 char, cast and get_format', () => {
      const mysql = { database: 'mysql' }
      const firstColumn = sql => parser.astify(sql, mysql).columns[0].expr

      it('CHAR with USING charset parses and round-trips', () => {
        const expr = firstColumn('SELECT CHAR(65 USING utf8mb4)')
        expect(expr.type).to.equal('function')
        expect(expr.name.name[0].value).to.equal('CHAR')
        expect(expr.args.value).to.have.lengthOf(1)
        expect(expr.args.value[0].value).to.equal(65)
        expect(expr.args.value[0].suffix).to.equal('USING UTF8MB4')
        expect(getParsedSql('SELECT CHAR(65 USING utf8mb4)')).to.equal('SELECT CHAR(65 USING UTF8MB4)')
      })
      it('CHAR with USING charset applies to the last argument only', () => {
        const expr = firstColumn('SELECT CHAR(65, 66 USING utf8mb4)')
        expect(expr.args.value.map(arg => arg.suffix)).to.deep.equal([undefined, 'USING UTF8MB4'])
        expect(getParsedSql('SELECT CHAR(65, 66 USING utf8mb4)')).to.equal('SELECT CHAR(65, 66 USING UTF8MB4)')
      })
      it('plain CHAR function still parses', () => {
        expect(getParsedSql('SELECT CHAR(65)')).to.equal('SELECT CHAR(65)')
      })
      it('CAST to SIGNED INTEGER and UNSIGNED INTEGER normalizes the dataType', () => {
        const signed = firstColumn('SELECT CAST(1 AS SIGNED INTEGER)')
        expect(signed.type).to.equal('cast')
        expect(signed.target[0].dataType).to.equal('SIGNED')
        expect(getParsedSql('SELECT CAST(1 AS SIGNED INTEGER)')).to.equal('SELECT CAST(1 AS SIGNED)')

        const unsigned = firstColumn('SELECT CAST(1 AS UNSIGNED INTEGER)')
        expect(unsigned.target[0].dataType).to.equal('UNSIGNED')
        expect(getParsedSql('SELECT CAST(1 AS UNSIGNED INTEGER)')).to.equal('SELECT CAST(1 AS UNSIGNED)')
      })
      it('CAST to SIGNED and UNSIGNED without INTEGER keeps the dataType', () => {
        expect(firstColumn('SELECT CAST(1 AS SIGNED)').target[0].dataType).to.equal('SIGNED')
        expect(firstColumn('SELECT CAST(1 AS UNSIGNED)').target[0].dataType).to.equal('UNSIGNED')
      })
      it('CAST to DOUBLE PRECISION normalizes to DOUBLE', () => {
        const expr = firstColumn('SELECT CAST(1.5 AS DOUBLE PRECISION)')
        expect(expr.target[0].dataType).to.equal('DOUBLE')
        expect(getParsedSql('SELECT CAST(1.5 AS DOUBLE PRECISION)')).to.equal('SELECT CAST(1.5 AS DOUBLE)')
      })
      it('CAST to DOUBLE is unchanged', () => {
        expect(getParsedSql('SELECT CAST(1.5 AS DOUBLE)')).to.equal('SELECT CAST(1.5 AS DOUBLE)')
      })
      it('GET_FORMAT takes a temporal keyword as an origin argument', () => {
        const expr = firstColumn("SELECT GET_FORMAT(DATE, 'EUR')")
        expect(expr.type).to.equal('function')
        expect(expr.name.name[0].value).to.equal('GET_FORMAT')
        expect(expr.args.value[0]).to.deep.include({ type: 'origin', value: 'date' })
        expect(expr.args.value[1].value).to.equal('EUR')
        expect(getParsedSql("SELECT GET_FORMAT(DATE, 'EUR')")).to.equal("SELECT GET_FORMAT(DATE, 'EUR')")
      })
      it('GET_FORMAT accepts TIME, DATETIME and TIMESTAMP keywords', () => {
        expect(getParsedSql("SELECT GET_FORMAT(TIME, 'ISO')")).to.equal("SELECT GET_FORMAT(TIME, 'ISO')")
        expect(getParsedSql("SELECT GET_FORMAT(DATETIME, 'JIS')")).to.equal("SELECT GET_FORMAT(DATETIME, 'JIS')")
        expect(getParsedSql("SELECT GET_FORMAT(TIMESTAMP, 'USA')")).to.equal("SELECT GET_FORMAT(TIMESTAMP, 'USA')")
      })
    })

    describe('mysql 8.4 utc functions, extract microsecond, parenthesized union', () => {
      const utcCases = [
        ['SELECT UTC_DATE', 'SELECT UTC_DATE'],
        ['SELECT UTC_DATE()', 'SELECT UTC_DATE()'],
        ['SELECT UTC_TIME', 'SELECT UTC_TIME'],
        ['SELECT UTC_TIME()', 'SELECT UTC_TIME()'],
        ['SELECT UTC_TIME(3)', 'SELECT UTC_TIME(3)'],
        ['SELECT UTC_TIMESTAMP', 'SELECT UTC_TIMESTAMP'],
        ['SELECT UTC_TIMESTAMP()', 'SELECT UTC_TIMESTAMP()'],
        ['SELECT UTC_TIMESTAMP(6)', 'SELECT UTC_TIMESTAMP(6)'],
      ]
      utcCases.forEach(([sql, expected]) => {
        it(`should parse and sqlify ${sql}`, () => {
          const ast = parser.astify(sql, { database: 'mysql' })
          expect(ast.columns[0].expr.type).to.equal('function')
          expect(ast.columns[0].expr.name.name[0].type).to.equal('origin')
          expect(getParsedSql(sql, { database: 'mysql' })).to.equal(expected)
        })
      })

      const extractUnits = [
        'MICROSECOND', 'SECOND', 'MINUTE', 'HOUR', 'DAY', 'WEEK', 'MONTH', 'QUARTER', 'YEAR',
        'SECOND_MICROSECOND', 'MINUTE_MICROSECOND', 'MINUTE_SECOND', 'HOUR_MICROSECOND',
        'HOUR_SECOND', 'HOUR_MINUTE', 'DAY_MICROSECOND', 'DAY_SECOND', 'DAY_MINUTE', 'DAY_HOUR',
        'YEAR_MONTH',
      ]
      extractUnits.forEach(unit => {
        it(`should accept EXTRACT(${unit} FROM ...)`, () => {
          const sql = `SELECT EXTRACT(${unit} FROM '10:11:12.5')`
          const ast = parser.astify(sql, { database: 'mysql' })
          expect(ast.columns[0].expr.args.field).to.equal(unit)
          expect(getParsedSql(sql, { database: 'mysql' })).to.equal(sql)
        })
      })

      it('EXTRACT(MICROSECOND FROM ...) keeps the unit in the AST', () => {
        const sql = "SELECT EXTRACT(MICROSECOND FROM '10:11:12.5')"
        const ast = parser.astify(sql, { database: 'mysql' })
        expect(ast.columns[0].expr.type).to.equal('extract')
        expect(ast.columns[0].expr.args.field).to.equal('MICROSECOND')
        expect(getParsedSql(sql, { database: 'mysql' })).to.equal(sql)
      })

      it('UNION with a parenthesized select as right operand is a set operation', () => {
        const sql = 'SELECT a FROM t1 UNION (SELECT b FROM t2 UNION ALL SELECT c FROM t3)'
        const ast = parser.astify(sql, { database: 'mysql' })
        expect(ast.type).to.equal('select')
        expect(ast.from).to.have.lengthOf(1)
        expect(ast.from[0].table).to.equal('t1')
        expect(ast.set_op).to.equal('union')
        expect(ast._next.type).to.equal('select')
        expect(ast._next._open_parens).to.equal(1)
        expect(ast._next.set_op).to.equal('union all')
        expect(ast._next._next.type).to.equal('select')
        expect(getParsedSql(sql, { database: 'mysql' })).to.equal(
          'SELECT `a` FROM `t1` UNION (SELECT `b` FROM `t2` UNION ALL SELECT `c` FROM `t3`)'
        )
      })

      it('UNION with a single parenthesized select round-trips', () => {
        const sql = 'SELECT a FROM t1 UNION (SELECT b FROM t2)'
        const ast = parser.astify(sql, { database: 'mysql' })
        expect(ast.set_op).to.equal('union')
        expect(ast._next.type).to.equal('select')
        expect(ast.from[0].table).to.equal('t1')
        expect(getParsedSql(sql, { database: 'mysql' })).to.equal('SELECT `a` FROM `t1` UNION (SELECT `b` FROM `t2`)')
      })

      it('parenthesized join still parses as a join', () => {
        const sql = 'SELECT * FROM t1 JOIN (SELECT b FROM t2) AS s ON t1.a = s.b'
        const ast = parser.astify(sql, { database: 'mysql' })
        expect(ast.from[1].join).to.equal('INNER JOIN')
        expect(ast.from[1].as).to.equal('s')
      })
    })

    describe('datatype union members', () => {
      const cases = [
        ['REAL', 'CREATE TABLE t (a REAL)'],
        ['DOUBLE PRECISION', 'CREATE TABLE t (a DOUBLE PRECISION)'],
        ['DEC', 'CREATE TABLE t (a DEC(5,2))'],
        ['BOOL', 'CREATE TABLE t (a BOOL)'],
        ['SERIAL', 'CREATE TABLE t (a SERIAL)'],
        ['NCHAR', 'CREATE TABLE t (a NCHAR(3))'],
        ['NVARCHAR', 'CREATE TABLE t (a NVARCHAR(5))'],
        ['CHARACTER VARYING', 'CREATE TABLE t (a CHARACTER VARYING(10))'],
      ]
      it('CHARACTER(n) is CHAR', () => {
        const ast = parser.astify('CREATE TABLE t (a CHARACTER(3))', { database: 'mysql' })
        const def = ast.create_definitions[0].definition
        expect(def.dataType).to.equal('CHAR')
        expect(def.length).to.equal(3)
        expect(def.parentheses).to.equal(true)
        expect(getParsedSql('CREATE TABLE t (a CHARACTER(3))')).to.equal('CREATE TABLE `t` (`a` CHAR(3))')
      })
      it('NATIONAL CHAR and NATIONAL VARCHAR are CHAR and VARCHAR', () => {
        const ast = parser.astify('CREATE TABLE t (a NATIONAL CHAR(3), b NATIONAL VARCHAR(5))', { database: 'mysql' })
        const [a, b] = ast.create_definitions.map(c => c.definition)
        expect(a.dataType).to.equal('CHAR')
        expect(a.length).to.equal(3)
        expect(a.parentheses).to.equal(true)
        expect(b.dataType).to.equal('VARCHAR')
        expect(b.length).to.equal(5)
        expect(b.parentheses).to.equal(true)
        expect(getParsedSql('CREATE TABLE t (a NATIONAL CHAR(3), b NATIONAL VARCHAR(5))')).to.equal(
          'CREATE TABLE `t` (`a` CHAR(3), `b` VARCHAR(5))'
        )
      })
      it('FIXED(p,s) is DECIMAL', () => {
        const ast = parser.astify('CREATE TABLE t (a FIXED(5,2), b FIXED, c FIXED(5,2) UNSIGNED)', { database: 'mysql' })
        const types = ast.create_definitions.map(c => c.definition.dataType)
        expect(types).to.deep.equal(['DECIMAL', 'DECIMAL', 'DECIMAL'])
        const def = ast.create_definitions[0].definition
        expect(def.length).to.equal(5)
        expect(def.scale).to.equal(2)
        expect(def.parentheses).to.equal(true)
        expect(ast.create_definitions[2].definition.suffix).to.deep.equal(['UNSIGNED'])
        expect(getParsedSql('CREATE TABLE t (a FIXED(5,2))')).to.equal('CREATE TABLE `t` (`a` DECIMAL(5, 2))')
        expect(getParsedSql('CREATE TABLE t (a FIXED)')).to.equal('CREATE TABLE `t` (`a` DECIMAL)')
      })
      it('INT1/INT2/INT3/INT8 map to MySQL integer types', () => {
        const ast = parser.astify('CREATE TABLE t (a INT1, b INT2, c INT3, d INT8, e INT1(4), f INT8 UNSIGNED)', { database: 'mysql' })
        const types = ast.create_definitions.map(c => c.definition.dataType)
        expect(types).to.deep.equal(['TINYINT', 'SMALLINT', 'MEDIUMINT', 'BIGINT', 'TINYINT', 'BIGINT'])
        expect(ast.create_definitions[4].definition.length).to.equal(4)
        expect(ast.create_definitions[5].definition.suffix).to.deep.equal(['UNSIGNED'])
        expect(getParsedSql('CREATE TABLE t (a INT1, b INT2, c INT3, d INT8, e INT1(4), f INT8 UNSIGNED)')).to.equal(
          'CREATE TABLE `t` (`a` TINYINT, `b` SMALLINT, `c` MEDIUMINT, `d` BIGINT, `e` TINYINT(4), `f` BIGINT UNSIGNED)'
        )
      })
      it('FLOAT8 maps to DOUBLE', () => {
        const ast = parser.astify('CREATE TABLE t (a FLOAT8, b FLOAT8(10, 2), c FLOAT8 UNSIGNED)', { database: 'mysql' })
        const types = ast.create_definitions.map(c => c.definition.dataType)
        expect(types).to.deep.equal(['DOUBLE', 'DOUBLE', 'DOUBLE'])
        expect(ast.create_definitions[1].definition.length).to.equal(10)
        expect(ast.create_definitions[1].definition.scale).to.equal(2)
        expect(ast.create_definitions[2].definition.suffix).to.deep.equal(['UNSIGNED'])
        expect(getParsedSql('CREATE TABLE t (a FLOAT8, b FLOAT8(10, 2), c FLOAT8 UNSIGNED)')).to.equal(
          'CREATE TABLE `t` (`a` DOUBLE, `b` DOUBLE(10, 2), `c` DOUBLE UNSIGNED)'
        )
        expect(() => parser.astify('CREATE TABLE t (b FLOAT8(10))', { database: 'mysql' })).to.throw()
      })
      it('MIDDLEINT is MEDIUMINT', () => {
        const ast = parser.astify('CREATE TABLE t (a MIDDLEINT, b MIDDLEINT(5), c MIDDLEINT UNSIGNED, d MEDIUMINT(5))', { database: 'mysql' })
        const types = ast.create_definitions.map(c => c.definition.dataType)
        expect(types).to.deep.equal(['MEDIUMINT', 'MEDIUMINT', 'MEDIUMINT', 'MEDIUMINT'])
        expect(ast.create_definitions[1].definition.length).to.equal(5)
        expect(ast.create_definitions[2].definition.suffix).to.deep.equal(['UNSIGNED'])
        expect(getParsedSql('CREATE TABLE t (a MIDDLEINT)')).to.equal('CREATE TABLE `t` (`a` MEDIUMINT)')
        expect(getParsedSql('CREATE TABLE t (a middleint)')).to.equal('CREATE TABLE `t` (`a` MEDIUMINT)')
      })
      it('LONG and LONG VARCHAR are MEDIUMTEXT', () => {
        const sql = 'CREATE TABLE t (a LONG, b LONG VARCHAR, c long varchar CHARACTER SET utf8mb4, d LONGTEXT)'
        const ast = parser.astify(sql, { database: 'mysql' })
        const types = ast.create_definitions.map(c => c.definition.dataType)
        expect(types).to.deep.equal(['MEDIUMTEXT', 'MEDIUMTEXT', 'MEDIUMTEXT', 'LONGTEXT'])
        expect(getParsedSql(sql)).to.equal(
          'CREATE TABLE `t` (`a` MEDIUMTEXT, `b` MEDIUMTEXT, `c` MEDIUMTEXT CHARACTER SET utf8mb4, `d` LONGTEXT)'
        )
      })
      cases.forEach(([dataType, sql]) => {
        it(`should return dataType ${dataType} for ${sql}`, () => {
          const ast = parser.astify(sql, { database: 'mysql' })
          expect(ast.create_definitions[0].definition.dataType).to.equal(dataType)
        })
      })
    })

    describe('mysql 8.4 operator precedence, && in expressions, BINARY operator', () => {
      const mysql = { database: 'mysql' }
      const exprOf = sql => parser.astify(sql, mysql).columns[0].expr

      it('shift binds looser than +: 1 << 2 + 1 is 1 << (2 + 1)', () => {
        const expr = exprOf('SELECT 1 << 2 + 1')
        expect(expr.type).to.equal('binary_expr')
        expect(expr.operator).to.equal('<<')
        expect(expr.left).to.deep.include({ type: 'number', value: 1 })
        expect(expr.right.operator).to.equal('+')
        expect(getParsedSql('SELECT 1 << 2 + 1', mysql)).to.equal('SELECT 1 << 2 + 1')
      })

      it('& binds looser than shift and tighter than |', () => {
        const expr = exprOf('SELECT 1 | 2 & 3 << 4')
        expect(expr.operator).to.equal('|')
        expect(expr.right.operator).to.equal('&')
        expect(expr.right.right.operator).to.equal('<<')
      })

      it('comparison binds looser than |: 1 = 1 | 2 is 1 = (1 | 2)', () => {
        const expr = exprOf('SELECT 1 = 1 | 2')
        expect(expr.operator).to.equal('=')
        expect(expr.right.operator).to.equal('|')
      })

      it('&& parses as an operator inside SUM()', () => {
        const expr = parser.astify('SELECT SUM(a && b) FROM t', mysql).columns[0].expr
        expect(expr.type).to.equal('aggr_func')
        expect(expr.args.expr.type).to.equal('binary_expr')
        expect(expr.args.expr.operator).to.equal('&&')
        expect(getParsedSql('SELECT SUM(a && b) FROM t', mysql)).to.equal('SELECT SUM(`a` && `b`) FROM `t`')
      })

      it('&& parses as one operand in IF arguments', () => {
        const expr = exprOf('SELECT IF(1, 1, NULL && a)')
        expect(expr.name.name[0].value).to.equal('IF')
        const args = expr.args.value
        expect(args).to.have.lengthOf(3)
        expect(args[0]).to.deep.include({ type: 'number', value: 1 })
        expect(args[1]).to.deep.include({ type: 'number', value: 1 })
        expect(args[2].type).to.equal('binary_expr')
        expect(args[2].operator).to.equal('&&')
        expect(args[2].left).to.deep.include({ type: 'null', value: null })
        expect(getParsedSql('SELECT IF(1, 1, NULL && a)', mysql)).to.equal('SELECT IF(1, 1, NULL && `a`)')
      })

      it('REGEXP accepts NULL as its right operand', () => {
        const expr = exprOf("SELECT 'a' REGEXP NULL")
        expect(expr.operator).to.equal('REGEXP')
        expect(expr.right).to.deep.include({ type: 'null', value: null })
        expect(getParsedSql("SELECT 'a' REGEXP NULL", mysql)).to.equal("SELECT 'a' REGEXP NULL")
      })

      it('BINARY is a unary operator around a string', () => {
        const expr = exprOf("SELECT BINARY 'a'")
        expect(expr.type).to.equal('unary_expr')
        expect(expr.operator).to.equal('BINARY')
        expect(expr.expr.type).to.equal('single_quote_string')
        expect(expr.expr.value).to.equal('a')
        expect(getParsedSql("SELECT BINARY 'a'", mysql)).to.equal("SELECT BINARY 'a'")
      })

      it('BINARY applies to a comparison operand, not the whole comparison', () => {
        const expr = exprOf("SELECT BINARY 'a' = 'A'")
        expect(expr.operator).to.equal('=')
        expect(expr.left.type).to.equal('unary_expr')
        expect(expr.left.operator).to.equal('BINARY')
        expect(getParsedSql("SELECT BINARY 'a' = 'A'", mysql)).to.equal("SELECT BINARY 'a' = 'A'")
      })

      it('BINARY accepts a number and NULL', () => {
        expect(exprOf('SELECT BINARY 123').operator).to.equal('BINARY')
        expect(exprOf('SELECT BINARY NULL').operator).to.equal('BINARY')
        expect(getParsedSql('SELECT BINARY 123', mysql)).to.equal('SELECT BINARY 123')
        expect(getParsedSql('SELECT BINARY NULL', mysql)).to.equal('SELECT BINARY NULL')
      })

      it('CAST to BINARY and _binary introducers still parse', () => {
        expect(getParsedSql("SELECT CAST('a' AS BINARY)", mysql)).to.equal("SELECT CAST('a' AS BINARY)")
        expect(getParsedSql("SELECT _binary 'hello'", mysql)).to.equal("SELECT _BINARY 'hello'")
      })
    })

  })


  describe('optimize table', () => {
    const SQL_LIST = [
      {
        title: 'plain optimize table',
        sql: ['OPTIMIZE TABLE t1', 'OPTIMIZE TABLE `t1`']
      },
      {
        title: 'optimize local table',
        sql: ['OPTIMIZE LOCAL TABLE t1', 'OPTIMIZE LOCAL TABLE `t1`']
      },
      {
        title: 'optimize no_write_to_binlog table',
        sql: ['OPTIMIZE NO_WRITE_TO_BINLOG TABLE t1', 'OPTIMIZE NO_WRITE_TO_BINLOG TABLE `t1`']
      },
      {
        title: 'optimize multiple tables',
        sql: ['optimize table t1, t2', 'OPTIMIZE TABLE `t1`, `t2`']
      },
      {
        title: 'optimize db-qualified tables',
        sql: ['OPTIMIZE TABLE db1.t1, t2', 'OPTIMIZE TABLE `db1`.`t1`, `t2`']
      }
    ]
    SQL_LIST.forEach(sqlInfo => {
      const { title, sql } = sqlInfo
      it(`should support ${title}`, () => {
        expect(getParsedSql(sql[0], { database: 'mysql' })).to.equal(sql[1])
      })
    })
    it('should throw error when optimize table has no table', () => {
      expect(() => parser.astify('OPTIMIZE TABLE', { database: 'mysql' })).to.throw()
      expect(() => parser.astify('OPTIMIZE', { database: 'mysql' })).to.throw()
    })
  })
})
