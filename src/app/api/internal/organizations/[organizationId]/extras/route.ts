import { fail } from '@/libs/http/responses';

export async function GET() {
  return fail('Deprecated: use /api/internal/organizations/[organizationId]/reservation', 410);
}
