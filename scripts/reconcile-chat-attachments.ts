import { parseArgs } from 'node:util';

import { loadEnvConfig } from '@next/env';

async function main() {
  const { values } = parseArgs({
    options: {
      'limit': { type: 'string', default: '100' },
      'init-storage': { type: 'boolean' },
      'adopt': { type: 'boolean' },
      'help': { type: 'boolean' },
    },
  });
  if (values.help) {
    console.log('Usage: npm run --silent chat:reconcile-attachments -- [--limit 1..1000] | --init-storage [--adopt]');
    return;
  }
  const limit = Number(values.limit);
  if (!Number.isInteger(limit) || limit < 1 || limit > 1000 || (values.adopt && !values['init-storage'])) {
    throw new Error('Invalid options');
  }
  loadEnvConfig(process.cwd(), process.env.NODE_ENV === 'development');
  const { connection } = await import('../src/libs/DB');
  const { initStorage, reconcileAttachments } = await import('../src/services/attachmentReconcile');
  try {
    // --init-storage runs with operator database credentials: the runtime role cannot write the record.
    if (values['init-storage']) {
      console.log(JSON.stringify({ operation: 'init_attachment_storage', result: await initStorage(!!values.adopt) }));
      return;
    }
    const result = await reconcileAttachments({ limit }, line => console.error(line));
    console.log(JSON.stringify({ operation: 'reconcile_chat_attachments', ...result }));
    // Exits non-zero while storage does not match its record, or any erased, offboarded or sensitive file
    // remains: none of those deletions is complete until then.
    if (!result.matched || result.erasure_outstanding || result.offboarding_outstanding || result.sensitive_outstanding) {
      process.exitCode = 1;
    }
  } finally {
    await connection.end();
  }
}

main().catch(() => {
  console.error('Attachment reconciliation failed');
  process.exitCode = 1;
});
