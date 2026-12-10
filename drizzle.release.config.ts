import { defineConfig } from 'drizzle-kit';

export default defineConfig({
  schema: './src/models/Schema.ts',
  out: './migrations/release',
  dialect: 'postgresql',
  migrations: { schema: 'commerce_migrations' },
});
