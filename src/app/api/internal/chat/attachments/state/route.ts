import { fail, ok } from '@/libs/http/responses';
import { assertInternalServiceAuth } from '@/libs/internalAuth';
import { attachmentState, stateRequest } from '@/services/chatAttachments';

export async function POST(request: Request) {
  const denied = assertInternalServiceAuth(request);
  if (denied) {
    return denied;
  }
  const parsed = stateRequest.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return fail('Invalid request', 422);
  }
  try {
    const version = await attachmentState(parsed.data);
    return version === null ? fail('Attachment state unavailable', 409) : ok({ state_version: version });
  } catch {
    return fail('Attachment state unavailable', 503);
  }
}
