USE mvcc_boot;
DELETE FROM mvcc_boot.many WHERE id >= 47800 AND id < 47900;
DELETE FROM mvcc_boot.indexed WHERE id >= 47800 AND id < 47900;
DELETE FROM mvcc_boot.orders WHERE id >= 47800 AND id < 47900;

INSERT INTO mvcc_boot.many (id, grp) VALUES (47800, 0), (47801, 1), (47802, 2), (47803, 3), (47804, 4), (47805, 5), (47806, 6), (47807, 7), (47808, 8), (47809, 9), (47810, 10), (47811, 11), (47812, 12), (47813, 13), (47814, 14), (47815, 15), (47816, 16), (47817, 17), (47818, 18), (47819, 19), (47820, 20), (47821, 21), (47822, 22), (47823, 23), (47824, 24), (47825, 25), (47826, 26), (47827, 27), (47828, 28), (47829, 29), (47830, 30), (47831, 31), (47832, 32), (47833, 33), (47834, 34), (47835, 35), (47836, 36), (47837, 37), (47838, 38), (47839, 39), (47840, 40), (47841, 41), (47842, 42), (47843, 43), (47844, 44), (47845, 45), (47846, 46), (47847, 47), (47848, 48), (47849, 49);
INSERT INTO mvcc_boot.many (id, grp) VALUES (47850, 50), (47851, 51), (47852, 52), (47853, 53), (47854, 54), (47855, 55), (47856, 56), (47857, 57), (47858, 58), (47859, 59), (47860, 60), (47861, 61), (47862, 62), (47863, 63), (47864, 64), (47865, 65), (47866, 66), (47867, 67), (47868, 68), (47869, 69), (47870, 70), (47871, 71), (47872, 72), (47873, 73), (47874, 74), (47875, 75), (47876, 76), (47877, 77), (47878, 78), (47879, 79), (47880, 80), (47881, 81), (47882, 82), (47883, 83), (47884, 84), (47885, 85), (47886, 86), (47887, 87), (47888, 88), (47889, 89), (47890, 90), (47891, 91), (47892, 92), (47893, 93), (47894, 94), (47895, 95), (47896, 96), (47897, 97), (47898, 98), (47899, 99);

INSERT INTO mvcc_boot.indexed (id, score, tag, code, email, nick) VALUES (47800, 500, 'g00', 47800, 'r47800@x.io', 'k00'), (47801, 501, 'g01', 47801, 'r47801@x.io', 'k01'), (47802, 502, 'g02', 47802, 'r47802@x.io', 'k02'), (47803, 503, 'g03', 47803, 'r47803@x.io', 'k03'), (47804, 504, 'g04', 47804, 'r47804@x.io', 'k04'), (47805, 505, 'g05', 47805, 'r47805@x.io', 'k05'), (47806, 506, 'g06', 47806, 'r47806@x.io', 'k06'), (47807, 507, 'g07', 47807, 'r47807@x.io', 'k07'), (47808, 508, 'g08', 47808, 'r47808@x.io', 'k08'), (47809, 509, 'g09', 47809, 'r47809@x.io', 'k09'), (47810, 510, 'g10', 47810, 'r47810@x.io', 'k10'), (47811, 511, 'g11', 47811, 'r47811@x.io', 'k11'), (47812, 512, 'g12', 47812, 'r47812@x.io', 'k12'), (47813, 513, 'g13', 47813, 'r47813@x.io', 'k13'), (47814, 514, 'g14', 47814, 'r47814@x.io', 'k14');
INSERT INTO mvcc_boot.indexed (id, score, tag, code, email, nick) VALUES (47815, 515, 'g15', 47815, 'r47815@x.io', 'k15'), (47816, 516, 'g16', 47816, 'r47816@x.io', 'k16'), (47817, 517, 'g17', 47817, 'r47817@x.io', 'k17'), (47818, 518, 'g18', 47818, 'r47818@x.io', 'k18'), (47819, 519, 'g19', 47819, 'r47819@x.io', 'k19'), (47820, 520, 'g20', 47820, 'r47820@x.io', 'k20'), (47821, 521, 'g21', 47821, 'r47821@x.io', 'k21'), (47822, 522, 'g22', 47822, 'r47822@x.io', 'k22'), (47823, 523, 'g23', 47823, 'r47823@x.io', 'k23'), (47824, 524, 'g24', 47824, 'r47824@x.io', 'k24'), (47825, 525, 'g25', 47825, 'r47825@x.io', 'k25'), (47826, 526, 'g26', 47826, 'r47826@x.io', 'k26'), (47827, 527, 'g27', 47827, 'r47827@x.io', 'k27'), (47828, 528, 'g28', 47828, 'r47828@x.io', 'k28'), (47829, 529, 'g29', 47829, 'r47829@x.io', 'k29');
INSERT INTO mvcc_boot.indexed (id, score, tag, code, email, nick) VALUES (47830, 530, 'g30', 47830, 'r47830@x.io', 'k30'), (47831, 531, 'g31', 47831, 'r47831@x.io', 'k31'), (47832, 532, 'g32', 47832, 'r47832@x.io', 'k32'), (47833, 533, 'g33', 47833, 'r47833@x.io', 'k33'), (47834, 534, 'g34', 47834, 'r47834@x.io', 'k34'), (47835, 535, 'g35', 47835, 'r47835@x.io', 'k35'), (47836, 536, 'g36', 47836, 'r47836@x.io', 'k36'), (47837, 537, 'g37', 47837, 'r47837@x.io', 'k37'), (47838, 538, 'g38', 47838, 'r47838@x.io', 'k38'), (47839, 539, 'g39', 47839, 'r47839@x.io', 'k39'), (47840, 540, 'g40', 47840, 'r47840@x.io', 'k40'), (47841, 541, 'g41', 47841, 'r47841@x.io', 'k41'), (47842, 542, 'g42', 47842, 'r47842@x.io', 'k42'), (47843, 543, 'g43', 47843, 'r47843@x.io', 'k43'), (47844, 544, 'g44', 47844, 'r47844@x.io', 'k44');
INSERT INTO mvcc_boot.indexed (id, score, tag, code, email, nick) VALUES (47845, 545, 'g45', 47845, 'r47845@x.io', 'k45'), (47846, 546, 'g46', 47846, 'r47846@x.io', 'k46'), (47847, 547, 'g47', 47847, 'r47847@x.io', 'k47'), (47848, 548, 'g48', 47848, 'r47848@x.io', 'k48'), (47849, 549, 'g49', 47849, 'r47849@x.io', 'k49'), (47850, 550, 'g50', 47850, 'r47850@x.io', 'k50'), (47851, 551, 'g51', 47851, 'r47851@x.io', 'k51'), (47852, 552, 'g52', 47852, 'r47852@x.io', 'k52'), (47853, 553, 'g53', 47853, 'r47853@x.io', 'k53'), (47854, 554, 'g54', 47854, 'r47854@x.io', 'k54'), (47855, 555, 'g55', 47855, 'r47855@x.io', 'k55'), (47856, 556, 'g56', 47856, 'r47856@x.io', 'k56'), (47857, 557, 'g57', 47857, 'r47857@x.io', 'k57'), (47858, 558, 'g58', 47858, 'r47858@x.io', 'k58'), (47859, 559, 'g59', 47859, 'r47859@x.io', 'k59');

UPDATE mvcc_boot.many SET grp = grp + 1000 WHERE id IN (47800, 47801, 47802, 47803, 47804, 47805, 47806, 47807, 47808, 47809, 47810, 47811, 47812, 47813, 47814, 47815, 47816, 47817, 47818, 47819, 47820, 47821, 47822, 47823, 47824, 47825, 47826, 47827, 47828, 47829, 47830, 47831, 47832, 47833, 47834, 47835, 47836, 47837, 47838, 47839, 47840, 47841, 47842, 47843, 47844, 47845, 47846, 47847, 47848, 47849, 47850, 47851, 47852, 47853, 47854, 47855, 47856, 47857, 47858, 47859, 47860, 47861, 47862, 47863, 47864, 47865, 47866, 47867, 47868, 47869, 47870, 47871, 47872, 47873, 47874, 47875, 47876, 47877, 47878, 47879, 47880, 47881, 47882, 47883, 47884, 47885, 47886, 47887, 47888, 47889, 47890, 47891, 47892, 47893, 47894, 47895, 47896, 47897, 47898, 47899);
SELECT id, grp FROM mvcc_boot.many WHERE id >= 47800 AND id < 47900 ORDER BY id;
SELECT id, grp FROM mvcc_boot.many WHERE id IN (47800, 47850, 47899) ORDER BY id;

UPDATE mvcc_boot.indexed SET score = score + 1000, tag = CONCAT('h', SUBSTRING(tag, 2)), code = code + 100000, email = CONCAT('q', SUBSTRING(email, 2)), nick = CONCAT('m', SUBSTRING(nick, 2)) WHERE id IN (47800, 47801, 47802, 47803, 47804, 47805, 47806, 47807, 47808, 47809, 47810, 47811, 47812, 47813, 47814, 47815, 47816, 47817, 47818, 47819, 47820, 47821, 47822, 47823, 47824, 47825, 47826, 47827, 47828, 47829, 47830, 47831, 47832, 47833, 47834, 47835, 47836, 47837, 47838, 47839, 47840, 47841, 47842, 47843, 47844, 47845, 47846, 47847, 47848, 47849, 47850, 47851, 47852, 47853, 47854, 47855, 47856, 47857, 47858, 47859);
SELECT id, score, tag, code, email, nick FROM mvcc_boot.indexed WHERE id >= 47800 AND id < 47860 ORDER BY id;
SELECT id FROM mvcc_boot.indexed WHERE score = 1530 AND tag = 'h30' ORDER BY id;
SELECT id FROM mvcc_boot.indexed WHERE score >= 1500 AND score < 1560 ORDER BY id;
SELECT id FROM mvcc_boot.indexed WHERE code = 147830 ORDER BY id;
SELECT id FROM mvcc_boot.indexed WHERE code = 47830 ORDER BY id;
SELECT id FROM mvcc_boot.indexed WHERE email = 'q47830@x.io' ORDER BY id;
SELECT id FROM mvcc_boot.indexed WHERE email = 'r47830@x.io' ORDER BY id;
SELECT id FROM mvcc_boot.indexed WHERE tag = 'h59' ORDER BY id;
SELECT id FROM mvcc_boot.indexed WHERE tag = 'g59' ORDER BY id;
SELECT id FROM mvcc_boot.indexed WHERE nick = 'm59' ORDER BY id;
SELECT id FROM mvcc_boot.indexed WHERE nick = 'k59' ORDER BY id;

BEGIN;
UPDATE mvcc_boot.many SET grp = grp + 5000 WHERE id IN (47800, 47801, 47802, 47803, 47804, 47805, 47806, 47807, 47808, 47809, 47810, 47811, 47812, 47813, 47814, 47815, 47816, 47817, 47818, 47819, 47820, 47821, 47822, 47823, 47824, 47825, 47826, 47827, 47828, 47829, 47830, 47831, 47832, 47833, 47834, 47835, 47836, 47837, 47838, 47839, 47840, 47841, 47842, 47843, 47844, 47845, 47846, 47847, 47848, 47849, 47850, 47851, 47852, 47853, 47854, 47855, 47856, 47857, 47858, 47859, 47860, 47861, 47862, 47863, 47864, 47865, 47866, 47867, 47868, 47869, 47870, 47871, 47872, 47873, 47874, 47875, 47876, 47877, 47878, 47879, 47880, 47881, 47882, 47883, 47884, 47885, 47886, 47887, 47888, 47889, 47890, 47891, 47892, 47893, 47894, 47895, 47896, 47897, 47898, 47899);
SELECT id, grp FROM mvcc_boot.many WHERE id >= 47800 AND id < 47900 ORDER BY id;
ROLLBACK;
SELECT id, grp FROM mvcc_boot.many WHERE id >= 47800 AND id < 47900 ORDER BY id;

BEGIN;
UPDATE mvcc_boot.indexed SET score = score + 10000, tag = CONCAT('j', SUBSTRING(tag, 2)), code = code + 100000, email = CONCAT('p', SUBSTRING(email, 2)), nick = CONCAT('n', SUBSTRING(nick, 2)) WHERE id IN (47800, 47801, 47802, 47803, 47804, 47805, 47806, 47807, 47808, 47809, 47810, 47811, 47812, 47813, 47814, 47815, 47816, 47817, 47818, 47819, 47820, 47821, 47822, 47823, 47824, 47825, 47826, 47827, 47828, 47829, 47830, 47831, 47832, 47833, 47834, 47835, 47836, 47837, 47838, 47839, 47840, 47841, 47842, 47843, 47844, 47845, 47846, 47847, 47848, 47849, 47850, 47851, 47852, 47853, 47854, 47855, 47856, 47857, 47858, 47859);
SELECT id, score, tag, code, email, nick FROM mvcc_boot.indexed WHERE id >= 47800 AND id < 47860 ORDER BY id;
SELECT id FROM mvcc_boot.indexed WHERE code = 247830 ORDER BY id;
SELECT id FROM mvcc_boot.indexed WHERE score = 11530 AND tag = 'j30' ORDER BY id;
SELECT id FROM mvcc_boot.indexed WHERE email = 'p47830@x.io' ORDER BY id;
ROLLBACK;
SELECT id, score, tag, code, email, nick FROM mvcc_boot.indexed WHERE id >= 47800 AND id < 47860 ORDER BY id;
SELECT id FROM mvcc_boot.indexed WHERE code = 147830 ORDER BY id;
SELECT id FROM mvcc_boot.indexed WHERE score = 1530 AND tag = 'h30' ORDER BY id;

BEGIN;
UPDATE mvcc_boot.indexed SET score = score + 10000, tag = CONCAT('j', SUBSTRING(tag, 2)), code = code + 100000, email = CONCAT('p', SUBSTRING(email, 2)), nick = CONCAT('n', SUBSTRING(nick, 2)) WHERE id IN (47800, 47801, 47802, 47803, 47804, 47805, 47806, 47807, 47808, 47809, 47810, 47811, 47812, 47813, 47814, 47815, 47816, 47817, 47818, 47819, 47820, 47821, 47822, 47823, 47824, 47825, 47826, 47827, 47828, 47829, 47830, 47831, 47832, 47833, 47834, 47835, 47836, 47837, 47838, 47839, 47840, 47841, 47842, 47843, 47844, 47845, 47846, 47847, 47848, 47849, 47850, 47851, 47852, 47853, 47854, 47855, 47856, 47857, 47858, 47859);
COMMIT;
SELECT id, score, tag, code, email, nick FROM mvcc_boot.indexed WHERE id >= 47800 AND id < 47860 ORDER BY id;
SELECT id FROM mvcc_boot.indexed WHERE code = 247830 ORDER BY id;
SELECT id FROM mvcc_boot.indexed WHERE code = 147830 ORDER BY id;
SELECT id FROM mvcc_boot.indexed WHERE score = 11530 AND tag = 'j30' ORDER BY id;
SELECT id FROM mvcc_boot.indexed WHERE email = 'p47830@x.io' ORDER BY id;
SELECT id FROM mvcc_boot.indexed WHERE nick = 'n30' ORDER BY id;

INSERT INTO mvcc_boot.indexed (id, score, tag, code, email, nick) VALUES (47860, 600, 'u1', 47860, 'e60@x.io', 'a60'), (47861, 601, 'u2', 47861, 'e61@x.io', 'a61'), (47862, 602, 'u3', NULL, NULL, 'a62'), (47863, 603, 'u4', 47863, 'e63@x.io', 'a63');
UPDATE IGNORE mvcc_boot.indexed SET code = 47861 WHERE id = 47860;
SELECT id, score, tag, code, email, nick FROM mvcc_boot.indexed WHERE id >= 47860 AND id < 47864 ORDER BY id;
SELECT id FROM mvcc_boot.indexed WHERE code = 47861 ORDER BY id;
UPDATE IGNORE mvcc_boot.indexed SET email = 'e61@x.io' WHERE id = 47860;
SELECT id, score, tag, code, email, nick FROM mvcc_boot.indexed WHERE id >= 47860 AND id < 47864 ORDER BY id;
UPDATE IGNORE mvcc_boot.indexed SET code = CASE WHEN id = 47860 THEN 47861 ELSE id + 100 END, email = CASE WHEN id = 47860 THEN 'e61@x.io' ELSE CONCAT('f', id, '@x.io') END WHERE id IN (47860, 47862, 47863);
SELECT id, score, tag, code, email, nick FROM mvcc_boot.indexed WHERE id >= 47860 AND id < 47864 ORDER BY id;
SELECT id FROM mvcc_boot.indexed WHERE code = 47962 ORDER BY id;
SELECT id FROM mvcc_boot.indexed WHERE email = 'f47863@x.io' ORDER BY id;
UPDATE IGNORE mvcc_boot.indexed SET score = NULL WHERE id = 47863;
SELECT id, score, tag, code, email, nick FROM mvcc_boot.indexed WHERE id >= 47860 AND id < 47864 ORDER BY id;
UPDATE IGNORE mvcc_boot.indexed SET tag = 'tagvaluethatistoolongforcol', nick = 'nicknamewaytoolong' WHERE id = 47862;
SELECT id, score, tag, code, email, nick FROM mvcc_boot.indexed WHERE id >= 47860 AND id < 47864 ORDER BY id;
SELECT id FROM mvcc_boot.indexed WHERE tag = 'tagvaluethatistoolong' ORDER BY id;
SELECT id FROM mvcc_boot.indexed WHERE nick = 'nicknamewa' ORDER BY id;
UPDATE IGNORE mvcc_boot.indexed SET score = score + 1 WHERE id = 47863;
SELECT id, score, tag, code, email, nick FROM mvcc_boot.indexed WHERE id >= 47860 AND id < 47864 ORDER BY id;

INSERT INTO mvcc_boot.indexed (id, score, tag, code, email, nick) VALUES (47870, 700, 'v1', 47870, 'v70@x.io', 'b70'), (47871, 701, 'v2', 47871, 'v71@x.io', 'b71');
UPDATE IGNORE mvcc_boot.indexed SET code = 47890 WHERE id IN (47870, 47871);
SELECT id, score, tag, code, email, nick FROM mvcc_boot.indexed WHERE id >= 47870 AND id < 47872 ORDER BY id;
SELECT id FROM mvcc_boot.indexed WHERE code = 47890 ORDER BY id;

INSERT INTO mvcc_boot.orders (id, name, qty) VALUES (47880, 'ord', 3), (47881, 'ord2', NULL);
UPDATE mvcc_boot.orders SET qty = qty + 1, name = CONCAT(name, qty) WHERE id = 47880;
SELECT id, name, qty FROM mvcc_boot.orders WHERE id = 47880;
UPDATE mvcc_boot.orders SET name = CONCAT(name, qty), qty = qty * 10 WHERE id = 47880;
SELECT id, name, qty FROM mvcc_boot.orders WHERE id = 47880;
UPDATE mvcc_boot.orders SET qty = IFNULL(qty, 5), name = CONCAT(name, qty) WHERE id = 47881;
SELECT id, name, qty FROM mvcc_boot.orders WHERE id >= 47880 AND id < 47882 ORDER BY id;

DELETE FROM mvcc_boot.many WHERE id >= 47800 AND id < 47900;
DELETE FROM mvcc_boot.indexed WHERE id >= 47800 AND id < 47900;
DELETE FROM mvcc_boot.orders WHERE id >= 47800 AND id < 47900;
