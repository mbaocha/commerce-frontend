import { fail, ok } from '@/libs/http/responses';
import { assertInternalServiceAuth } from '@/libs/internalAuth';
import { attachmentManifest, manifestRequest } from '@/services/chatAttachments';

export async function POST(request: Request) {
  const denied = assertInternalServiceAuth(request);
  if (denied) {
    return denied;
  }
  const parsed = manifestRequest.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return fail('Invalid request', 422);
  }
  try {
    const attachments = await attachmentManifest(parsed.data);
    const response = attachments ? ok({ attachments }) : fail('Attachments unavailable', 404);
    response.headers.set('Cache-Control', 'private, no-store');
    return response;
  } catch {
    return fail('Attachments unavailable', 503);
  }
}
