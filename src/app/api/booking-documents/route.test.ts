import { Buffer } from 'node:buffer';

import { NextRequest } from 'next/server';
import { beforeEach, expect, it, vi } from 'vitest';

import { viewBookingDocument } from '@/services/bookingDocuments';

import { POST } from './route';

vi.mock('@/services/bookingDocuments', () => ({ viewBookingDocument: vi.fn() }));
vi.mock('@/services/chatEmbed', () => ({ boundedText: (request: Request) => request.text() }));
const view = vi.mocked(viewBookingDocument);

const ask = (headers: Record<string, string> = {}, body = '{"bookingId":1,"attachment":"a"}') => POST(new NextRequest('https://commerce.example.org/api/booking-documents', {
  method: 'POST',
  body,
  headers: { 'sec-fetch-site': 'same-origin', 'content-type': 'application/json', ...headers },
}));

beforeEach(() => {
  vi.resetAllMocks();
});

it.each([
  [{ 'sec-fetch-site': 'cross-site' }],
  [{ 'content-type': 'text/plain' }],
  [{ 'content-encoding': 'gzip' }],
])('refuses a request with %o before reading anything', async (headers) => {
  expect((await ask(headers)).status).toBe(403);
  expect(view).not.toHaveBeenCalled();
});

it('streams an image and answers a PDF with page images only, never cached', async () => {
  view.mockResolvedValueOnce({ status: 'image', data: Buffer.from('pixels'), contentType: 'image/png' });
  const image = await ask();

  expect([image.status, image.headers.get('content-type'), image.headers.get('cache-control'), image.headers.get('x-content-type-options')])
    .toEqual([200, 'image/png', 'private, no-store', 'nosniff']);
  expect(await image.text()).toBe('pixels');

  view.mockResolvedValueOnce({ status: 'pages', pages: [{ page: 1, data: 'x' }] });
  const pages = await ask();

  expect(await pages.json()).toEqual({ pages: [{ page: 1, data: 'x' }] });
  expect(pages.headers.get('cache-control')).toBe('private, no-store');
});

it.each([['denied', 403], ['busy', 503], ['undisplayable', 422]] as const)('answers %s with %s', async (status, code) => {
  view.mockResolvedValue({ status });

  expect((await ask()).status).toBe(code);
});

it('answers an unreadable body as unavailable', async () => {
  expect((await ask({}, 'not json')).status).toBe(503);
  expect(view).not.toHaveBeenCalled();
});
