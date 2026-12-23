import { fail, ok } from '@/libs/http/responses';
import { assertInternalServiceAuth } from '@/libs/internalAuth';
import { bindAttachments, bindRequest } from '@/services/chatAttachments';

export async function POST(request: Request) {
  const denied = assertInternalServiceAuth(request);
  if (denied) {
    return denied;
  }
  const parsed = bindRequest.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return fail('Invalid request', 422);
  }
  try {
    return await bindAttachments(parsed.data) ? ok({ bound: true }) : fail('Attachments unavailable', 404);
  } catch {
    return fail('Attachments unavailable', 503);
  }
}
