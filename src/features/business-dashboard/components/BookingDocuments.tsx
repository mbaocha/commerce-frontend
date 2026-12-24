'use client';

import { useCallback, useEffect, useState } from 'react';

import { loadBookingDocuments, removeBookingDocument } from '@/app/actions/booking-documents';
import { Button } from '@/components/ui/button';
import { operatorDialog } from '@/components/ui/operatorDialog';

// ADR-012 5C.4: files kept with a booking, for operators with the documents right. Nothing is shown to
// anyone else, and nothing here calls a file verified or complete.
export const GENERATED_COPY_NOTICE = 'This is a generated copy. Parts may be missing or may not display. A blank area does not mean the customer left it out. Ask the customer for another copy if you need one.';

type Listing = NonNullable<Awaited<ReturnType<typeof loadBookingDocuments>>>;
type Shown = { id: string; sources: string[] };

export function BookingDocuments({ bookingId }: { bookingId: number }) {
  const [listing, setListing] = useState<Listing | null>(null);
  const [shown, setShown] = useState<Shown | null>(null);
  const [status, setStatus] = useState('');
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    setListing(await loadBookingDocuments(bookingId).catch(() => null));
  }, [bookingId]);
  useEffect(() => {
    setShown(null);
    setStatus('');
    void load();
  }, [load]);
  // Object URLs of a shown image are released with it.
  useEffect(() => () => shown?.sources.filter(source => source.startsWith('blob:')).forEach(source => URL.revokeObjectURL(source)), [shown]);

  if (!listing?.documents.length) {
    return null;
  }

  async function view(id: string) {
    setBusy(true);
    setShown(null);
    setStatus('Preparing the document…');
    try {
      const response = await fetch('/api/booking-documents', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        cache: 'no-store',
        body: JSON.stringify({ bookingId, attachment: id }),
      });
      if (!response.ok) {
        setStatus(response.status === 503
          ? 'The document viewer is busy. Try again in a moment.'
          : response.status === 422 ? 'This document cannot be displayed. Ask the customer for another copy.' : 'You can’t view this document.');
        return;
      }
      if (response.headers.get('content-type')?.startsWith('image/')) {
        setShown({ id, sources: [URL.createObjectURL(await response.blob())] });
      } else {
        const { pages } = await response.json() as { pages: { page: number; data: string }[] };
        setShown({ id, sources: pages.map(page => `data:image/${page.data.startsWith('/9j/') ? 'jpeg' : 'png'};base64,${page.data}`) });
      }
      setStatus('');
    } catch {
      setStatus('The document could not be loaded. Try again.');
    } finally {
      setBusy(false);
    }
  }

  async function remove(id: string) {
    if (!await operatorDialog('Delete this document? It cannot be restored.', 'Delete document')) {
      return;
    }
    setBusy(true);
    const removed = await removeBookingDocument({ bookingId, attachment: id }).catch(() => false);
    setShown(null);
    setStatus(removed ? 'Document deleted.' : 'The document wasn’t deleted. Only an administrator can delete it.');
    await load();
    setBusy(false);
  }

  return (
    <section className="space-y-3 border-t border-border pt-4" aria-labelledby="booking-documents-title">
      <h3 id="booking-documents-title" className="text-sm font-semibold text-foreground">Documents</h3>
      <ul className="space-y-3 text-sm">
        {listing.documents.map(item => (
          <li key={item.id} className="space-y-2">
            <p>
              {item.requirements.join(', ')}
              {' · '}
              {item.type === 'pdf' ? `PDF, ${item.pages} ${item.pages === 1 ? 'page' : 'pages'}` : 'Image'}
              {' · kept until '}
              {new Date(item.keptUntil).toLocaleDateString()}
            </p>
            <div className="flex flex-wrap gap-2">
              <Button type="button" variant="outline" disabled={busy} onClick={() => void view(item.id)}>View</Button>
              {listing.canDelete && (
                <Button type="button" variant="outline" disabled={busy} className="text-destructive" onClick={() => void remove(item.id)}>Delete document</Button>
              )}
            </div>
            {shown?.id === item.id && (
              <div className="space-y-2">
                {item.type === 'pdf' && <p role="note" className="rounded-md bg-muted p-2">{GENERATED_COPY_NOTICE}</p>}
                {shown.sources.map((source, index) => (
                  // eslint-disable-next-line @next/next/no-img-element, react/no-array-index-key -- in-memory page images in page order
                  <img key={index} src={source} alt={`Page ${index + 1}`} className="w-full rounded border" />
                ))}
              </div>
            )}
          </li>
        ))}
      </ul>
      <p role="status" className="text-sm">{status}</p>
    </section>
  );
}
