import { loadEnvConfig } from '@next/env';

async function check() {
  loadEnvConfig(process.cwd(), true);
  const { schemaReady } = await import('../src/libs/schemaReadiness');
  const { connection } = await import('../src/libs/DB');
  try {
    return await schemaReady();
  } finally {
    await connection.end();
  }
}

check().catch(() => false).then((ready) => {
  if (!ready) {
    console.error('Commerce database unavailable or incompatible. See docs/COMMERCE_MIGRATIONS.md.');
    process.exitCode = 1;
  }
});
