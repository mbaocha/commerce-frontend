import { fail } from '@/libs/http/responses';

export function POST() {
  return fail('Not found', 404);
}
