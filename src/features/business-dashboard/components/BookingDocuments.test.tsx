import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';

import { loadBookingDocuments, removeBookingDocument } from '@/app/actions/booking-documents';

import { BookingDocuments, GENERATED_COPY_NOTICE } from './BookingDocuments';

vi.mock('@/app/actions/booking-documents', () => ({ loadBookingDocuments: vi.fn(), removeBookingDocument: vi.fn() }));
const confirm = vi.hoisted(() => vi.fn());
vi.mock('@/components/ui/operatorDialog', () => ({ operatorDialog: confirm }));

const load = vi.mocked(loadBookingDocuments);
const listed = (type: 'pdf' | 'png', canDelete = false) => ({ canDelete, documents: [{ id: 'a', type, pages: 1, requirements: ['Referral letter'], keptUntil: '2030-01-01T00:00:00.000Z' }] });
const answer = (response: Response) => vi.stubGlobal('fetch', vi.fn(async () => response));

beforeEach(() => {
  vi.resetAllMocks();
});

it('shows nothing to someone without the right', async () => {
  load.mockResolvedValue(null);
  const { container } = render(<BookingDocuments bookingId={1} />);
  await vi.waitFor(() => expect(load).toHaveBeenCalled());

  expect(container).toBeEmptyDOMElement();
});

it('shows the generated-copy notice with every PDF view, and offers no deletion without the right', async () => {
  load.mockResolvedValue(listed('pdf'));
  answer(Response.json({ pages: [{ page: 1, data: 'iVBORw0KGgo=' }] }));
  render(<BookingDocuments bookingId={1} />);
  fireEvent.click(await screen.findByRole('button', { name: 'View' }));

  expect(await screen.findByRole('note')).toHaveTextContent(GENERATED_COPY_NOTICE);
  expect(screen.getByRole('img', { name: 'Page 1' })).toHaveAttribute('src', 'data:image/png;base64,iVBORw0KGgo=');
  expect(screen.queryByRole('button', { name: 'Delete document' })).not.toBeInTheDocument();
  expect(document.body).not.toHaveTextContent(/verified|complete/i);
});

it.each([
  [503, 'The document viewer is busy. Try again in a moment.'],
  [422, 'This document cannot be displayed. Ask the customer for another copy.'],
  [403, 'You can’t view this document.'],
])('says what happened when the view answers %s', async (status, words) => {
  load.mockResolvedValue(listed('pdf'));
  answer(new Response('', { status }));
  render(<BookingDocuments bookingId={1} />);
  fireEvent.click(await screen.findByRole('button', { name: 'View' }));

  expect(await screen.findByText(words)).toBeInTheDocument();
  expect(screen.queryByRole('img')).not.toBeInTheDocument();
});

it('deletes only after confirmation', async () => {
  load.mockResolvedValue(listed('png', true));
  vi.mocked(removeBookingDocument).mockResolvedValue(true);
  confirm.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  render(<BookingDocuments bookingId={1} />);
  const button = await screen.findByRole('button', { name: 'Delete document' });
  fireEvent.click(button);
  await vi.waitFor(() => expect(confirm).toHaveBeenCalledTimes(1));

  expect(removeBookingDocument).not.toHaveBeenCalled();

  fireEvent.click(button);

  expect(await screen.findByText('Document deleted.')).toBeInTheDocument();
  expect(removeBookingDocument).toHaveBeenCalledWith({ bookingId: 1, attachment: 'a' });
});
