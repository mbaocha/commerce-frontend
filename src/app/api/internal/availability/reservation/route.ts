import { fail } from '@/libs/http/responses';

export function GET() {
  return fail('Not found', 404);
}
