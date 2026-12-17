import { Buffer } from 'node:buffer';

import { connection } from '@/libs/DB';
import { commandSchema, inspectPublication, writePublication } from '@/services/organizationEntityPublication';

async function main() {
  if (!process.env.DB_HOST || !process.env.DB_PORT || !process.env.DB_NAME || !process.env.DB_USER) {
    throw new Error('Explicit Commerce operator database connection settings are required');
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > 256 * 1024) {
      throw new Error('Configuration command exceeds the input limit');
    }
    chunks.push(chunk);
  }
  const request = commandSchema.parse(JSON.parse(Buffer.concat(chunks).toString('utf8')));
  if (request.action === 'inspect') {
    return inspectPublication(request.organization_id);
  }
  return writePublication(request);
}

main().then(result => console.log(JSON.stringify(result))).catch((failure: unknown) => {
  const reason = failure instanceof Error && !('query' in failure)
    ? failure.message
    : 'Commerce rejected the database operation';
  console.error(reason);
  process.exitCode = 1;
}).finally(() => connection.end());
