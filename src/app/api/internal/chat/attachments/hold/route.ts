import { fail, ok } from '@/libs/http/responses';
import { assertInternalServiceAuth } from '@/libs/internalAuth';
import { holdAttachments, holdRequest } from '@/services/attachmentHold';

export async function POST(request: Request) {
  const denied = assertInternalServiceAuth(request);
  if (denied) {
    return denied;
  }
  const parsed = holdRequest.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return fail('Invalid request', 422);
  }
  try {
    const result = await holdAttachments(parsed.data);
    return ok(result);
  } catch {
    return fail('Attachments unavailable', 503);
  }
}
