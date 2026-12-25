// ADR-012 Phase 6 (6C-1, 6C-2): WhatsApp transport worker and its one-shot maintenance modes.
import { parseArgs } from 'node:util';

import { loadEnvConfig } from '@next/env';

const usage = 'Usage: npm run whatsapp:worker -- [--cleanup | --purge | --rekey [--check]]';

async function main() {
  const { values } = parseArgs({ options: {
    cleanup: { type: 'boolean' },
    purge: { type: 'boolean' },
    rekey: { type: 'boolean' },
    check: { type: 'boolean' },
  } });
  if ([values.cleanup, values.purge, values.rekey].filter(Boolean).length > 1 || (values.check && !values.rekey)) {
    throw new Error(usage);
  }
  loadEnvConfig(process.cwd(), process.env.NODE_ENV === 'development');
  const { connection } = await import('../src/libs/DB');
  const queue = await import('../src/services/whatsappQueue');
  try {
    if (values.cleanup) {
      console.log(JSON.stringify(await queue.cleanup()));
    } else if (values.purge) {
      const result = await queue.purge();
      console.log(JSON.stringify(result));
      process.exitCode = result.remaining ? 1 : 0;
    } else if (values.rekey) {
      const result = values.check ? { failed: 0, left: await queue.rekeyCheck() } : await queue.rekey();
      console.log(JSON.stringify(result));
      // Non-zero while anything live is still on an old key: it must stay configured.
      process.exitCode = result.failed || Object.values(result.left).some(Boolean) ? 1 : 0;
    } else {
      const stop = new AbortController();
      process.once('SIGINT', () => stop.abort());
      process.once('SIGTERM', () => stop.abort());
      const { createMetaClient } = await import('../src/services/whatsappMeta');
      const { runTurn } = await import('../src/services/whatsappTurn');
      await queue.runWorker({ signal: stop.signal, meta: createMetaClient(), turn: runTurn });
    }
  } finally {
    await connection.end();
  }
}

main().catch((error: Error) => {
  // Refusals and usage are fixed text; anything else may quote a row.
  console.error(error.message.startsWith('Refused') || error.message === usage ? error.message : 'WhatsApp worker failed');
  process.exitCode = 1;
});
