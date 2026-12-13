import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:https';
import next from 'next';

const env = process.env;
for (const key of ['CORE_FINGERPRINT', 'DIALOGCART_SERVING_VALIDATOR_MANIFEST',
  'DB_PASSWORD', 'INTERNAL_API_SECRET', 'CLERK_SECRET_KEY', 'STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET']) {
  if (!env[key]) throw new Error('Missing ' + key);
}
execFileSync('/usr/local/bin/python', [
  '-B', '-m', 'core.config.validate_entity_publication', '--release-manifest',
  env.DIALOGCART_SERVING_VALIDATOR_MANIFEST, env.CORE_FINGERPRINT,
], { cwd: '/opt/dialogcart/src', env: { NODE_ENV: 'production', PYTHONNOUSERSITE: '1' } });
const app = next({ dev: false, hostname: '0.0.0.0', port: 3000 });
await app.prepare();
const server = createServer({
  cert: readFileSync('/tls/cert.pem'),
  key: readFileSync('/tls/key.pem'),
}, app.getRequestHandler());
server.listen(3000, '0.0.0.0');
