const mysql = require('mysql2/promise');

before(async () => {
  const region = process.env.AWS_REGION ?? process.env.AWS_DEFAULT_REGION;
  if (!region) {
    console.error('region must be set with AWS_REGION or AWS_DEFAULT_REGION');
    process.exit(-1);
  }
  const conn = await mysql.createConnection({
    host: process.env.DB_HOST ?? 'localhost',
    port: parseInt(process.env.DB_PORT ?? '3306'),
    user: process.env.DB_USER ?? 'root',
    password: process.env.DB_PASSWORD ?? '',
  });
  try {
    await conn.query('SET GLOBAL autocommit = 1');
  } finally {
    await conn.end();
  }
});
