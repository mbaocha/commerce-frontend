import { defineConfig } from 'drizzle-kit';

// Connection settings for db:studio. Generation uses drizzle.release.config.ts.
export default defineConfig({
  dialect: 'postgresql',
  dbCredentials: {
    host: process.env.DB_HOST || 'localhost',
    port: Number.parseInt(process.env.DB_PORT || '5432'),
    user: process.env.DB_USER || 'postgres',
    password: process.env.DB_PASSWORD || '',
    database: process.env.DB_NAME || 'dialogcart',
    ssl: process.env.DB_SSL === 'true'
      ? { rejectUnauthorized: false }
      : false,
  },
  verbose: true,
  strict: true,
});
