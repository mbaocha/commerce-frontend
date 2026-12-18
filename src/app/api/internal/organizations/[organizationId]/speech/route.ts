import { fail, ok } from '@/libs/http/responses';
import { assertInternalServiceAuth } from '@/libs/internalAuth';
import { speechSettings } from '@/services/speechSettings';

export async function GET(request: Request, context: { params: Promise<{ organizationId: string }> }) {
  const denied = assertInternalServiceAuth(request);
  if (denied) {
    return denied;
  }
  const { organizationId } = await context.params;
  const id = Number(organizationId);
  if (!/^[1-9]\d*$/.test(organizationId) || id > 2147483647) {
    return fail('Invalid organization', 422);
  }
  try {
    const settings = await speechSettings(id);
    const response = ok({ ...settings, language: 'en' });
    response.headers.set('Cache-Control', 'private, no-store');
    return response;
  } catch {
    return fail('Speech settings unavailable', 503);
  }
}
