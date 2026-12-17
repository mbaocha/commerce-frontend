import { schemaReady } from '@/libs/schemaReadiness';

export const dynamic = 'force-dynamic';

export async function GET() {
  const ready = await schemaReady().catch(() => false);
  return Response.json({ status: ready ? 'ok' : 'unavailable' }, {
    status: ready ? 200 : 503,
    headers: { 'Cache-Control': 'no-store' },
  });
}
