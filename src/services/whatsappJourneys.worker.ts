// ADR-012 6G J3, test only: the real worker loop in its own process, so a test can kill it and
// start another. Meta is the test's loopback fake; the Opus decoder is a stand-in program.
// Settings come from the environment that whatsappJourneys.db.test.ts gives the child.
import { Buffer } from 'node:buffer';
import process from 'node:process';

async function main() {
  const meta = process.env.J3_META_URL!;
  const real = globalThis.fetch;
  // The provider's session read, for the sessions that existed when this process was started.
  const sessions: Record<string, string> = JSON.parse(process.env.J3_SESSIONS ?? '{}');
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = String(input?.url ?? input);
    if (url.startsWith('https://api.clerk.com/')) {
      const id = /\/v1\/sessions\/([^/?]+)/.exec(url)?.[1] ?? '';
      const now = Date.now();
      return sessions[id]
        ? Response.json({ object: 'session', id, client_id: 'client_6g', user_id: sessions[id], status: 'active', last_active_at: now, created_at: now, updated_at: now, expire_at: now + 3_600_000, abandon_at: now + 3_600_000 })
        : Response.json({ errors: [{ code: 'resource_not_found', message: 'not found' }] }, { status: 404 });
    }
    if (url.startsWith('https://graph.facebook.com')) {
      return real(url.replace('https://graph.facebook.com', meta), init);
    }
    if (url.startsWith('https://media.example.test')) {
      return new Response(Buffer.from(process.env.J3_OGG!, 'base64'));
    }
    return real(input, init);
  }) as typeof fetch;

  const { DECODER_TOOLS } = await import('./voiceDecode');
  if (process.env.J3_DECODER) {
    DECODER_TOOLS.opusdec = process.env.J3_DECODER;
  }
  const { createMetaClient } = await import('./whatsappMeta');
  const queue = await import('./whatsappQueue');
  const { runTurn } = await import('./whatsappTurn');

  // Stops after the turn settles and before anything is sent: one loop, held in the handler.
  const hold = !!process.env.J3_STOP_AFTER_SETTLE;
  const turn: typeof runTurn = async (claim) => {
    const result = await runTurn(claim);
    console.log(`j3 settled ${result}`);
    if (hold) {
      await new Promise(() => {});
    }
    return result;
  };
  const stop = new AbortController();
  process.once('SIGTERM', () => stop.abort());
  console.log('j3 worker started');
  await queue.runWorker({
    signal: stop.signal,
    meta: createMetaClient({ baseUrl: meta, timeoutMs: Number(process.env.J3_META_TIMEOUT ?? 30_000) }),
    turn,
    idleMs: 200,
    ...(hold ? { limits: { total: 1, perEndpoint: 1 } } : {}),
  });
}

main().catch((error: Error) => {
  console.error(`j3 worker failed: ${error.stack}`);
  process.exit(1);
});
