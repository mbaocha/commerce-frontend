// @vitest-environment jsdom

import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import KnowledgeDocuments from './KnowledgeDocuments';

const doc = { id: 9, name: 'guide.txt', status: 'pending', chunkCount: 2, fileSizeBytes: 20, serviceIds: null, comparison: false };
vi.mock('@/app/actions/knowledge', () => ({
  loadDocuments: async () => ({ success: true, data: [doc], services: [{ id: 3, name: 'Consultation' }, { id: 4, name: 'Assessment' }] }),
}));

afterEach(() => vi.unstubAllGlobals());

it('requires explicit classification and preserves pending evidence after rejection', async () => {
  const send = vi.fn().mockResolvedValueOnce({ ok: false, json: async () => ({ success: false }) })
    .mockResolvedValueOnce({ ok: true, json: async () => ({ success: true, data: { document: { ...doc, status: 'indexed', serviceIds: [3] } } }) });
  vi.stubGlobal('fetch', send);
  render(<KnowledgeDocuments />);
  const apply = await screen.findByRole('button', { name: 'Apply scope to guide.txt' });

  expect(apply).toBeDisabled();

  fireEvent.change(screen.getByLabelText('Document scope'), { target: { value: 'services' } });

  expect(apply).toBeDisabled();

  fireEvent.click(screen.getByLabelText('Consultation'));
  fireEvent.click(screen.getByLabelText('Assessment'));
  fireEvent.click(screen.getByLabelText(/compares/));
  fireEvent.click(apply);

  expect(await screen.findByText(/Could not update/)).toBeVisible();
  expect(screen.getByText('Pending classification')).toBeVisible();

  const body = send.mock.calls[0]![1].body as FormData;

  expect(body.get('document_id')).toBe('9');
  expect(body.get('operation')).toBe('classify');
  expect(JSON.parse(String(body.get('scope')))).toEqual({ type: 'services', service_ids: [3, 4], comparison: true });

  fireEvent.click(screen.getByLabelText('Assessment'));
  fireEvent.click(apply);

  expect(await screen.findByText('Indexed')).toBeVisible();
  expect(JSON.parse(send.mock.calls[1]![1].body.get('scope'))).toEqual({ type: 'services', service_ids: [3], comparison: false });
});
