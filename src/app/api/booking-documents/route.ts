import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';

import { viewBookingDocument } from '@/services/bookingDocuments';
import { boundedText } from '@/services/chatEmbed';

// ADR-012 5C.4: the staff view of one booking document, for a signed-in operator with the documents right.
// Stored images are streamed; a PDF is answered with rendered page images only. No URL to the file exists.
const headers = { 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' };

const reply = (data: unknown, status = 200) => NextResponse.json(data, { status, headers });

export async function POST(request: NextRequest) {
  if (request.headers.get('sec-fetch-site') !== 'same-origin'
    || request.headers.get('content-type') !== 'application/json' || request.headers.has('content-encoding')) {
    return reply(null, 403);
  }
  try {
    const view = await viewBookingDocument(JSON.parse(await boundedText(request, 1024)));
    if (view.status === 'image') {
      return new NextResponse(new Uint8Array(view.data), { headers: { ...headers, 'Content-Type': view.contentType } });
    }
    if (view.status === 'pages') {
      return reply({ pages: view.pages });
    }
    return reply({ status: view.status }, view.status === 'denied' ? 403 : view.status === 'busy' ? 503 : 422);
  } catch {
    return reply(null, 503);
  }
}
