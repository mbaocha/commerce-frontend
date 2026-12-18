// @vitest-environment jsdom
import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import KnowledgeDocuments from './KnowledgeDocuments';
import { ServiceVideos } from './KnowledgeMedia';

const { load, remove } = vi.hoisted(() => ({ load: vi.fn(), remove: vi.fn() }));
vi.mock('@/app/actions/knowledge', () => ({ loadDocuments: load, deleteDocument: remove }));

afterEach(() => vi.unstubAllGlobals());

const services = [{ id: 3, name: 'Review (Layout)' }, { id: 4, name: 'Review (Editing)' }];
const source = { id: 41, mediaRevision: 'prior', name: 'Preparation', description: 'Wear plain colours.', fileType: 'video', fileUrl: 'https://vimeo.com/123', serviceIds: [3] };
const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
const field = (name: string, value: string) => fireEvent.change(screen.getByLabelText(name), { target: { value } });
const publish = () => screen.getByRole('button', { name: 'Publish source' });
const success = (document: unknown) => ({ ok: true, json: async () => ({ data: { document } }) });

it('creates and revises a scoped video, keeping the prior version after stale writes and removals', async () => {
  load.mockResolvedValue({ success: true, data: [], services });
  const send = vi.fn().mockResolvedValueOnce(success(source)).mockResolvedValueOnce({ ok: false, status: 409 });
  vi.stubGlobal('fetch', send);
  render(<KnowledgeDocuments />);
  fireEvent.click(await screen.findByText('Add video'));
  field('Title', source.name);
  field('Description', source.description);
  field('Video URL', source.fileUrl);
  field('Transcript (optional)', 'No stripes.');

  expect(publish()).toBeDisabled();

  field('Media scope', 'services');
  fireEvent.click(screen.getByLabelText(services[0]!.name));
  fireEvent.click(publish());

  expect(await screen.findByText('Published and indexed.')).toBeVisible();
  expect(JSON.parse(send.mock.calls[0]![1].body.get('metadata'))).toMatchObject({
    kind: 'video',
    scope: { type: 'services', service_ids: [3] },
    transcript: 'No stripes.',
  });

  click('Edit Preparation');
  field('Title', 'New name');
  fireEvent.click(publish());

  expect(await screen.findByText(/Could not publish/)).toBeVisible();
  expect(JSON.parse(send.mock.calls[1]![1].body.get('metadata')).previous).toEqual({ id: 41, revision: 'prior' });

  click('Cancel');
  remove.mockResolvedValueOnce({ success: false }).mockResolvedValueOnce({ success: true });
  click('Remove Preparation');

  expect(await screen.findByText(/Could not verify removal/)).toBeVisible();
  expect(remove).toHaveBeenCalledWith(41, 'prior');

  click('Remove Preparation');

  expect(await screen.findByText('Source removed.')).toBeVisible();
  expect(screen.queryByText('Preparation')).not.toBeInTheDocument();
});

it('requires an explicit choice after retirement and replaces an image with its revision', async () => {
  load.mockResolvedValue({ success: true, data: [{ ...source, serviceIds: [9], fileType: 'image', alt: 'Plain shirt' }], services });
  const send = vi.fn().mockResolvedValueOnce(success({ ...source, fileType: 'image', mediaRevision: 'next' }));
  vi.stubGlobal('fetch', send);
  render(<KnowledgeDocuments />);
  fireEvent.click(await screen.findByRole('button', { name: 'Edit Preparation' }));

  expect(publish()).toBeDisabled();
  expect(screen.getByLabelText(/Unavailable service/)).toBeChecked();

  field('Media scope', 'tenant');
  fireEvent.change(screen.getByLabelText(/Replacement image/), { target: { files: [new File(['png'], 'photo.png')] } });
  fireEvent.click(publish());

  expect(await screen.findByText('Published and indexed.')).toBeVisible();

  const body = send.mock.calls[0]![1].body;

  expect(JSON.parse(body.get('metadata'))).toMatchObject({ previous: { id: 41, revision: 'prior' }, alt: 'Plain shirt', scope: { type: 'tenant' } });
  expect(body.get('file').name).toBe('photo.png');
});

it('limits service editing to its own individual videos', async () => {
  load.mockResolvedValue({ success: true, data: [source, { ...source, id: 2, name: 'Shared', serviceIds: [3, 4] }, { ...source, id: 3, name: 'Other', serviceIds: [4] }], services });
  const send = vi.fn().mockResolvedValueOnce(success(source));
  vi.stubGlobal('fetch', send);
  render(<ServiceVideos serviceId={3} />);
  click('Manage explanatory videos');
  fireEvent.click(await screen.findByRole('button', { name: 'Edit Preparation' }));

  expect(screen.queryByText('Shared')).not.toBeInTheDocument();
  expect(screen.queryByText('Other')).not.toBeInTheDocument();
  expect(screen.queryByLabelText('Media scope')).not.toBeInTheDocument();

  fireEvent.click(publish());

  expect(await screen.findByText('Published and indexed.')).toBeVisible();
  expect(JSON.parse(send.mock.calls[0]![1].body.get('metadata')).scope).toEqual({ type: 'services', service_ids: [3], comparison: false });
});
