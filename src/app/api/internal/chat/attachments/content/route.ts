import { fail } from '@/libs/http/responses';
import { assertInternalServiceAuth } from '@/libs/internalAuth';
import { attachmentContent, contentRequest } from '@/services/chatAttachments';

export async function POST(request: Request) {
  const denied = assertInternalServiceAuth(request);
  if (denied) {
    return denied;
  }
  const parsed = contentRequest.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return fail('Invalid request', 422);
  }
  try {
    const content = await attachmentContent(parsed.data);
    if (content === 'unreadable') {
      return fail('Attachments unavailable', 415);
    }
    return content
      ? new Response(new Uint8Array(content.data), { headers: { 'Content-Type': content.contentType, 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' } })
      : fail('Attachments unavailable', 404);
  } catch {
    return fail('Attachments unavailable', 503);
  }
}
