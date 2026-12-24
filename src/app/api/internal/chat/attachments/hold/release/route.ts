import { fail, ok } from '@/libs/http/responses';
import { assertInternalServiceAuth } from '@/libs/internalAuth';
import { holdReleaseRequest, releaseHold } from '@/services/attachmentHold';

export async function POST(request: Request) {
  const denied = assertInternalServiceAuth(request);
  if (denied) {
    return denied;
  }
  const parsed = holdReleaseRequest.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return fail('Invalid request', 422);
  }
  try {
    await releaseHold(parsed.data.organization, parsed.data.operation_key);
    return ok({ released: true });
  } catch {
    return fail('Attachments unavailable', 503);
  }
}
