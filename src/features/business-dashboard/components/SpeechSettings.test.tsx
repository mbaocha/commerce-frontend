import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import SpeechSettings from './SpeechSettings';

const actions = vi.hoisted(() => ({ loadSpeechSettings: vi.fn(), saveSpeechSettings: vi.fn() }));
vi.mock('@/app/actions/speech', () => actions);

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

beforeEach(() => {
  actions.loadSpeechSettings.mockResolvedValue(stored);
  actions.saveSpeechSettings.mockImplementation(async value => value);
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

it('offers no spoken-reply control even when the saved setting is on', async () => {
  render(<SpeechSettings />);

  expect(await screen.findByRole('checkbox', { name: 'Allow incoming voice messages' })).toBeInTheDocument();
  expect(screen.getByRole('checkbox', { name: 'Allow customer files' })).toBeInTheDocument();
  expect(screen.getAllByRole('checkbox')).toHaveLength(2);
  expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
  expect(document.body).not.toHaveTextContent(/spoken repl|accompanies|default reply|language|british/i);
});

it('keeps the saved spoken-reply values when the remaining controls change', async () => {
  render(<SpeechSettings />);

  fireEvent.click(await screen.findByRole('checkbox', { name: 'Allow incoming voice messages' }));
  await screen.findByText('Saved');

  expect(actions.saveSpeechSettings).toHaveBeenLastCalledWith({ ...stored, incoming: true });

  fireEvent.click(screen.getByRole('checkbox', { name: 'Allow customer files' }));
  await screen.findByText('Saved');

  expect(actions.saveSpeechSettings).toHaveBeenCalledTimes(2);
  expect(actions.saveSpeechSettings).toHaveBeenLastCalledWith({ ...stored, incoming: true, attachments: true });
});
