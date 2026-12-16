import { config } from 'dotenv';
import path from 'path';

config({ path: path.resolve(__dirname, '../../.env.test'), override: true });

const dbUrl = process.env.DATABASE_URL ?? '';
if (!dbUrl.includes('localhost:5435') || !dbUrl.includes('stayeasy_test')) {
  throw new Error(
    `Refusing to run tests: DATABASE_URL does not look like the test database.\nGot: ${dbUrl}`
  );
}

if (process.env.REDIS_PORT !== '6380') {
  throw new Error(
    `Refusing to run tests: REDIS_PORT must be 6380 (test Redis). Got: ${process.env.REDIS_PORT}`
  );
}