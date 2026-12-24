'use server';

import { deleteBookingDocument, listBookingDocuments } from '@/services/bookingDocuments';

export async function loadBookingDocuments(bookingId: number) {
  return listBookingDocuments(bookingId);
}

export async function removeBookingDocument(input: { bookingId: number; attachment: string }) {
  return deleteBookingDocument(input);
}
