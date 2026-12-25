import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import SpeechSettings from './SpeechSettings';

const actions = vi.hoisted(() => ({ loadSpeechSettings: vi.fn(), saveSpeechSettings: vi.fn() }));
vi.mock('@/app/actions/speech', () => actions);

const website = vi.hoisted(() => ({ loadWebsiteChat: vi.fn(), configureChat: vi.fn() }));
vi.mock('@/app/[locale]/(auth)/business-dashboard/conversations/actions', () => website);

// A tenant that switched spoken replies on before they were withdrawn (ADR-012 P6-D6).
const stored = {
  organizationId: 7,
  revision: '1adfe399-ee30-4cd8-b8a6-ce061d436414',
  incoming: false,
  outgoing: true,
  defaultAudio: true,
  language: 'en',
  voice: 'british-2',
  attachments: false,
};

const voice = () => screen.getByRole('switch', { name: 'Allow incoming voice messages' });
const files = () => screen.getByRole('switch', { name: 'Allow customer files' });
const loadFailure = 'We couldn\'t load these settings. You may need owner access.';

function deferred() {
  let resolve!: (value: unknown) => void;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

beforeEach(() => {
  website.loadWebsiteChat.mockResolvedValue({ service: 'https://chat.example.com', sites: [] });
  actions.loadSpeechSettings.mockResolvedValue(stored);
  actions.saveSpeechSettings.mockImplementation(async value => value);
});

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

it('shows exactly two described switches with the stored state', async () => {
  actions.loadSpeechSettings.mockResolvedValue({ ...stored, attachments: true });
  render(<SpeechSettings />);

  expect(screen.getByRole('heading', { name: 'Customer Messages' })).toBeInTheDocument();
  expect(screen.getByText('Set up chat on your website and choose what customers can send you.')).toBeInTheDocument();
  expect(await screen.findByRole('switch', { name: 'Allow incoming voice messages' })).not.toBeChecked();
  expect(files()).toBeChecked();
  expect(screen.getAllByRole('switch')).toHaveLength(2);
  expect(voice()).toHaveAccessibleDescription('Customers can send a voice recording instead of typing, where voice is available. Recordings are in English. Bookings and payments still need a written or on-screen confirmation.');
  expect(files()).toHaveAccessibleDescription(/up to 5 MB each.*where file sharing is available\..*Ask customers to type anything essential\./);
});

it('offers no spoken-reply control even when the saved setting is on', async () => {
  render(<SpeechSettings />);

  await screen.findByRole('switch', { name: 'Allow incoming voice messages' });

  expect(screen.getAllByRole('switch')).toHaveLength(2);
  expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
  expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
  expect(document.body).not.toHaveTextContent(/spoken repl|accompanies|default reply|language|british/i);
});

it('keeps the saved spoken-reply values when the remaining controls change', async () => {
  render(<SpeechSettings />);

  fireEvent.click(await screen.findByRole('switch', { name: 'Allow incoming voice messages' }));
  await screen.findByText('Saved');

  expect(actions.saveSpeechSettings).toHaveBeenLastCalledWith({ ...stored, incoming: true });

  fireEvent.click(files());
  await waitFor(() => expect(screen.getAllByText('Saved')).toHaveLength(2));

  expect(actions.saveSpeechSettings).toHaveBeenCalledTimes(2);
  expect(actions.saveSpeechSettings).toHaveBeenLastCalledWith({ ...stored, incoming: true, attachments: true });
});

it('disables both switches and announces the row while a save is in flight', async () => {
  const save = deferred();
  actions.saveSpeechSettings.mockReturnValue(save.promise);
  render(<SpeechSettings />);
  fireEvent.click(await screen.findByRole('switch', { name: 'Allow customer files' }));

  expect(voice()).toBeDisabled();
  expect(files()).toBeDisabled();
  expect(screen.getByText('Saving…')).toHaveAttribute('role', 'status');

  fireEvent.click(voice());

  expect(actions.saveSpeechSettings).toHaveBeenCalledTimes(1);

  await act(async () => save.resolve({ ...stored, attachments: true }));

  expect(screen.getByText('Saved')).toHaveAttribute('role', 'status');
  expect(voice()).toBeEnabled();
  expect(files()).toBeChecked();
});

it.each([
  ['rejected', () => actions.saveSpeechSettings.mockRejectedValue(new Error('offline'))],
  ['refused', () => actions.saveSpeechSettings.mockResolvedValue(null)],
])('re-reads stored settings after a %s save', async (_, fail) => {
  fail();
  // Another owner changed the files setting, which is why the revision no longer matches.
  const newer = { ...stored, revision: 'b0b7c2de-0000-4000-8000-000000000000', attachments: true };
  actions.loadSpeechSettings.mockResolvedValueOnce(stored).mockResolvedValue(newer);
  render(<SpeechSettings />);
  fireEvent.click(await screen.findByRole('switch', { name: 'Allow incoming voice messages' }));

  expect(await screen.findByText('Not saved. Try again.')).toHaveAttribute('role', 'status');
  expect(actions.loadSpeechSettings).toHaveBeenCalledTimes(2);
  expect(voice()).not.toBeChecked();
  expect(files()).toBeChecked();
  expect(voice()).toBeEnabled();

  actions.saveSpeechSettings.mockImplementation(async value => value);
  fireEvent.click(voice());
  await screen.findByText('Saved');

  expect(actions.saveSpeechSettings).toHaveBeenLastCalledWith({ ...newer, incoming: true });
});

it.each([
  ['returns nothing', () => actions.loadSpeechSettings.mockResolvedValueOnce(null)],
  ['rejects', () => actions.loadSpeechSettings.mockRejectedValueOnce(new Error('offline'))],
])('offers a retry when loading %s', async (_, fail) => {
  fail();
  render(<SpeechSettings />);

  expect(await screen.findByText(loadFailure)).toHaveAttribute('role', 'status');
  expect(screen.queryByRole('switch')).not.toBeInTheDocument();

  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));

  expect(await screen.findAllByRole('switch')).toHaveLength(2);
  expect(screen.queryByText(loadFailure)).not.toBeInTheDocument();
});

it('shows the could-not-load state when the re-read after a failed save also fails', async () => {
  actions.saveSpeechSettings.mockResolvedValue(null);
  actions.loadSpeechSettings.mockResolvedValueOnce(stored).mockResolvedValueOnce(null);
  render(<SpeechSettings />);
  fireEvent.click(await screen.findByRole('switch', { name: 'Allow customer files' }));

  expect(await screen.findByText(loadFailure)).toBeInTheDocument();
  expect(screen.queryByRole('switch')).not.toBeInTheDocument();

  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));

  expect(await screen.findByRole('switch', { name: 'Allow customer files' })).toBeEnabled();
  expect(screen.queryByText('Not saved. Try again.')).not.toBeInTheDocument();
});

it('ignores a save that settles after unmount', async () => {
  const save = deferred();
  actions.saveSpeechSettings.mockReturnValue(save.promise);
  const view = render(<SpeechSettings />);
  fireEvent.click(await screen.findByRole('switch', { name: 'Allow customer files' }));
  view.unmount();

  await act(async () => save.resolve(null));

  expect(actions.loadSpeechSettings).toHaveBeenCalledTimes(1);
});
