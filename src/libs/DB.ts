import { drizzle } from 'drizzle-orm/node-postgres';
import { PHASE_PRODUCTION_BUILD } from 'next/dist/shared/lib/constants';
import { Pool } from 'pg';

import { signals } from '@/libs/operations';
import * as schema from '@/models/Schema';

// Postgres configuration
const pgConfig = {
  host: process.env.DB_HOST || 'localhost',
  port: Number.parseInt(process.env.DB_PORT || '5432'),
  user: process.env.DB_USER || 'postgres',
  password: process.env.DB_PASSWORD || '',
  database: process.env.DB_NAME || 'dialogcart',
  ssl: process.env.DB_SSL === 'true'
    ? { rejectUnauthorized: true }
    : false,
};

function connect(): { connection: Pool; db: ReturnType<typeof drizzle> } {
  if (process.env.NEXT_PHASE !== PHASE_PRODUCTION_BUILD) {
  // Development mode - use connection pooling
    const global = globalThis as unknown as {
      connection: Pool;
      db: ReturnType<typeof drizzle>;
    };

    if (!global.connection) {
      global.connection = new Pool({
        ...pgConfig,
        max: 10,
        idleTimeoutMillis: 30000,
        connectionTimeoutMillis: 30000, // Increased to 30s
      });

      global.db = drizzle(global.connection, { schema });
    }

    return { connection: global.connection, db: global.db };
  } else {
  // Production mode
    const connection = new Pool({
      ...pgConfig,
      max: 10,
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 30000, // Increased to 30s
    });

    return { connection, db: drizzle(connection, { schema }) };
  }
}

const { connection, db } = connect();

// Migrations should be run manually via CLI: npm run db:migrate
// Do NOT run migrations automatically on DB initialization

if (process.env.DC_OTLP_ENDPOINT) {
  signals.dcPool = () => ({
    pool_size: connection.totalCount,
    pool_available: connection.idleCount,
    pool_max: connection.options.max,
    requests_waiting: connection.waitingCount,
  });
}

export { connection, db };
