import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import WebsiteChat from './WebsiteChat';

const actions = vi.hoisted(() => ({ loadWebsiteChat: vi.fn(), configureChat: vi.fn() }));
vi.mock('@/app/[locale]/(auth)/business-dashboard/conversations/actions', () => actions);

const service = 'https://chat.example.com';
const off = { installation: 'i-1', origin: 'https://www.example.org', revision: 'r-1', enabled: false, verified: false, available: true };
const on = { ...off, revision: 'r-2', enabled: true, verified: true };
const other = { ...off, installation: 'i-2', origin: 'https://shop.example.org', revision: 'r-9' };
const data = (...sites: (typeof off)[]) => ({ service, sites });

const loadFailure = 'We couldn\'t load website chat. You may need administrator access.';
const invalid = 'Enter your website\'s address, like https://www.example.com';
const notSetUp = 'This website isn\'t set up for chat yet. Check the address, or contact DialogCart to add it.';
const notFound = 'We couldn\'t find the code on your website. Check both steps, then try again.';
const changed = 'Your code has changed. Copy both parts again, then try again.';
const notOff = 'Chat wasn\'t turned off. Try again.';
const failed = 'Something went wrong. Try again.';
const unapproved = 'This website isn\'t approved for chat. Contact DialogCart to add it.';

const button = (name: string) => screen.getByRole('button', { name });
const address = () => screen.getByRole('textbox', { name: 'Website address' });
const row = (origin: string) => screen.getByRole('listitem', { name: origin });

function deferred() {
  let resolve!: (value: unknown) => void;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function shown(...sites: (typeof off)[]) {
  actions.loadWebsiteChat.mockResolvedValueOnce(data(...sites));
  const view = render(<WebsiteChat />);
  await screen.findByRole('heading', { level: 4, name: 'Website chat' });
  await waitFor(() => expect(screen.queryByText('Loading...')).not.toBeInTheDocument());
  return view;
}

function enter(value: string) {
  fireEvent.change(address(), { target: { value } });
  fireEvent.click(button('Continue'));
}

beforeEach(() => {
  actions.loadWebsiteChat.mockResolvedValue(data(off));
});

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

it('shows loading, then the address form when there is no website', async () => {
  actions.loadWebsiteChat.mockResolvedValue(data());
  render(<WebsiteChat />);

  expect(screen.getByText('Loading...')).toBeInTheDocument();
  expect(screen.getByText('Let customers message you from your website.')).toBeInTheDocument();
  expect(await screen.findByRole('textbox', { name: 'Website address' })).toBeEnabled();
  expect(screen.queryByRole('button', { name: 'Add another website' })).not.toBeInTheDocument();
  expect(screen.queryByRole('switch')).not.toBeInTheDocument();
});

it.each([
  ['returns nothing', () => actions.loadWebsiteChat.mockResolvedValueOnce(null)],
  ['rejects', () => actions.loadWebsiteChat.mockRejectedValueOnce(new Error('offline'))],
])('offers a retry when loading %s', async (_, fail) => {
  fail();
  render(<WebsiteChat />);

  expect(await screen.findByText(loadFailure)).toHaveAttribute('role', 'status');

  fireEvent.click(button('Try again'));

  expect(await screen.findByText(off.origin)).toBeInTheDocument();
  expect(screen.queryByText(loadFailure)).not.toBeInTheDocument();
});

it('shows the exact file text and script for the only website', async () => {
  await shown(off);

  expect(within(row(off.origin)).getByText('Off')).toBeInTheDocument();
  expect(screen.getByText(/^Step 1:/)).toHaveTextContent('https://www.example.org/.well-known/dialogcart-chat.txt');
  expect(screen.getByText('i-1:r-1')).toBeInTheDocument();
  expect(screen.getByText(/^Step 2:/)).toHaveTextContent('your homepage and every page where chat should appear');
  expect(screen.getByText('<script defer src="https://chat.example.com/dialogcart-chat.js" data-installation="i-1" data-revision="r-1"></script>')).toBeInTheDocument();
  expect(button('Copy file text')).toBeEnabled();
  expect(button('Copy script')).toBeEnabled();
  expect(button('Turn on chat')).toBeEnabled();
  expect(screen.queryByRole('button', { name: 'Set up' })).not.toBeInTheDocument();
  expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
  expect(button('Add another website')).toBeEnabled();
  expect(document.body).not.toHaveTextContent(/\b(?:origin|tenant|preview)\b/i);
});

it('keeps steps behind Set up when there are several websites', async () => {
  await shown(off, other);

  expect(screen.queryByRole('button', { name: 'Turn on chat' })).not.toBeInTheDocument();

  const setUp = within(row(other.origin)).getByRole('button', { name: 'Set up' });
  fireEvent.click(setUp);

  expect(setUp).toHaveAttribute('aria-expanded', 'true');
  expect(screen.getByText('i-2:r-9')).toBeInTheDocument();
  expect(screen.queryByText('i-1:r-1')).not.toBeInTheDocument();
});

it('copies each part and says when it cannot', async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal('navigator', { clipboard: { writeText } });
  await shown(off);

  fireEvent.click(button('Copy file text'));

  expect(await screen.findByText('Copied')).toHaveAttribute('role', 'status');
  expect(writeText).toHaveBeenLastCalledWith('i-1:r-1');

  writeText.mockRejectedValueOnce(new Error('denied'));
  fireEvent.click(button('Copy script'));

  expect(await screen.findByText('Couldn\'t copy. Select the text and copy it.')).toHaveAttribute('role', 'status');
  expect(writeText).toHaveBeenLastCalledWith(expect.stringContaining('data-installation="i-1"'));
});

it('says it cannot copy when there is no clipboard', async () => {
  vi.stubGlobal('navigator', {});
  await shown(off);

  fireEvent.click(button('Copy file text'));

  expect(await screen.findByText('Couldn\'t copy. Select the text and copy it.')).toBeInTheDocument();
});

it('offers no steps or form while the service is unavailable, but can still turn chat off', async () => {
  actions.loadWebsiteChat.mockResolvedValue({ service: null, sites: [{ ...on, available: false }, { ...other, available: false }] });
  render(<WebsiteChat />);

  expect(await screen.findByText('Website chat isn\'t available right now.')).toBeInTheDocument();
  expect(button('Turn off chat')).toBeEnabled();
  expect(screen.queryByText(unapproved)).not.toBeInTheDocument();
  expect(screen.queryByText(/^Step 1:/)).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Set up' })).not.toBeInTheDocument();
  expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Add another website' })).not.toBeInTheDocument();
});

it.each([['off', off, 0], ['on', on, 1]])('explains an unapproved website that is %s', async (_, site, turnOff) => {
  await shown({ ...site, available: false });

  expect(screen.getByText(unapproved)).toBeInTheDocument();
  expect(screen.queryByText(/^Step 1:/)).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Turn on chat' })).not.toBeInTheDocument();
  expect(screen.queryAllByRole('button', { name: 'Turn off chat' })).toHaveLength(turnOff);
});

it.each([
  ['www.example.org', 'https://www.example.org'],
  ['  https://WWW.example.org/contact?x=1  ', 'https://www.example.org'],
  ['www.example.org/about', 'https://www.example.org'],
])('reads %j as %s', async (typed, origin) => {
  actions.configureChat.mockResolvedValue(null);
  await shown();

  enter(typed);

  expect(await screen.findByText(notSetUp)).toHaveAttribute('role', 'status');
  expect(actions.configureChat).toHaveBeenCalledWith({ action: 'preview', origin });
  expect(address()).toBeEnabled();
});

it.each(['', 'http://www.example.org', 'ftp://example.org', 'two words', 'owner@example.org'])('refuses the address %j', async (typed) => {
  await shown();

  enter(typed);

  expect(screen.getByText(invalid)).toHaveAttribute('role', 'status');
  expect(actions.configureChat).not.toHaveBeenCalled();
});

it('adds another website, opens its steps and moves focus to it', async () => {
  actions.configureChat.mockResolvedValue({ ...other, service });
  await shown(on);
  actions.loadWebsiteChat.mockResolvedValue(data(on, other));
  fireEvent.click(button('Add another website'));

  enter('shop.example.org');

  expect(await screen.findByText('i-2:r-9')).toBeInTheDocument();
  expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
  expect(row(other.origin)).toHaveFocus();
});

it.each([['with no website', data()], ['once the website was added', data(off)]])('reports a failed add %s', async (_, after) => {
  actions.configureChat.mockRejectedValue(new Error('offline'));
  await shown();
  actions.loadWebsiteChat.mockResolvedValue(after);

  enter('www.example.org');

  expect(await screen.findByText(failed)).toHaveAttribute('role', 'status');
  expect(actions.loadWebsiteChat).toHaveBeenCalledTimes(2);
  expect(address()).toBeEnabled();
});

it('shows the load failure when the list cannot be re-read after adding', async () => {
  actions.configureChat.mockResolvedValue({ ...off, service });
  await shown();
  actions.loadWebsiteChat.mockResolvedValue(null);

  enter('www.example.org');

  expect(await screen.findByText(loadFailure)).toBeInTheDocument();
});

it('checks the website once, then shows chat on', async () => {
  const check = deferred();
  actions.configureChat.mockReturnValue(check.promise);
  await shown(off);
  actions.loadWebsiteChat.mockResolvedValue(data(on));

  fireEvent.click(button('Turn on chat'));

  expect(screen.getByText('Checking your website…')).toHaveAttribute('role', 'status');
  expect(button('Turn on chat')).toBeDisabled();
  expect(button('Add another website')).toBeDisabled();

  fireEvent.click(button('Turn on chat'));

  expect(actions.configureChat).toHaveBeenCalledTimes(1);
  expect(actions.configureChat).toHaveBeenCalledWith({ action: 'verify', origin: off.origin, installation: 'i-1', revision: 'r-1' });

  await act(async () => check.resolve({ ...on, service }));

  expect(screen.getByText('On')).toHaveAttribute('role', 'status');
  expect(screen.queryByText('Checking your website…')).not.toBeInTheDocument();
  expect(row(off.origin)).toHaveFocus();
});

it.each([
  ['the code is missing', off, notFound],
  ['the code changed', { ...off, revision: 'r-3' }, changed],
])('explains that %s', async (_, after, message) => {
  actions.configureChat.mockResolvedValue(null);
  await shown(off);
  actions.loadWebsiteChat.mockResolvedValue(data(after));

  fireEvent.click(button('Turn on chat'));

  expect(await screen.findByText(message)).toHaveAttribute('role', 'status');
  expect(screen.getByText(`i-1:${after.revision}`)).toBeInTheDocument();
  expect(button('Turn on chat')).toBeEnabled();
});

it('shows chat on when an unanswered check had succeeded', async () => {
  actions.configureChat.mockResolvedValue(null);
  await shown(off);
  actions.loadWebsiteChat.mockResolvedValue(data(on));

  fireEvent.click(button('Turn on chat'));

  expect(await screen.findByText('On')).toBeInTheDocument();
  expect(screen.queryByText(notFound)).not.toBeInTheDocument();
  expect(screen.queryByText(changed)).not.toBeInTheDocument();
});

it.each([['off', off, 'Off'], ['on', on, 'On']])('re-reads after a failed check and shows %s', async (_, after, state) => {
  actions.configureChat.mockRejectedValue(new Error('offline'));
  await shown(off);
  actions.loadWebsiteChat.mockResolvedValue(data(after));

  fireEvent.click(button('Turn on chat'));

  expect(await screen.findByText(failed)).toHaveAttribute('role', 'status');
  expect(screen.getByText(state)).toBeInTheDocument();
});

it('makes no call when the owner keeps chat on', async () => {
  await shown(on);
  const trigger = button('Turn off chat');
  trigger.focus();
  fireEvent.click(trigger);
  const dialog = screen.getByRole('dialog', { name: `Turn off chat on ${on.origin}?` });

  expect(dialog).toHaveAccessibleDescription('Customers chatting now will lose access straight away. To turn chat on again, you\'ll need to put new code on your website.');

  fireEvent.click(within(dialog).getByRole('button', { name: 'Keep chat on' }));

  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  expect(actions.configureChat).not.toHaveBeenCalled();

  await waitFor(() => expect(trigger).toHaveFocus());
});

function turnOff() {
  fireEvent.click(button('Turn off chat'));
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Turn off chat' }));
}

it('turns chat off after confirmation and keeps focus on the website', async () => {
  actions.configureChat.mockResolvedValue({ ...off, service });
  await shown(on);
  actions.loadWebsiteChat.mockResolvedValue(data({ ...off, revision: 'r-3' }));

  turnOff();

  expect(await screen.findByText('Off')).toBeInTheDocument();
  expect(actions.configureChat).toHaveBeenCalledWith({ action: 'disable', origin: on.origin, installation: 'i-1', revision: 'r-2' });
  expect(screen.queryByText(notOff)).not.toBeInTheDocument();

  await waitFor(() => expect(row(on.origin)).toHaveFocus());
});

it.each([
  ['is refused', () => actions.configureChat.mockResolvedValue(null)],
  ['fails', () => actions.configureChat.mockRejectedValue(new Error('offline'))],
])('says chat is still on when turning it off %s', async (_, fail) => {
  fail();
  await shown(on);
  actions.loadWebsiteChat.mockResolvedValue(data(on));

  turnOff();

  expect(await screen.findByText(notOff)).toHaveAttribute('role', 'status');
  expect(screen.getByText('On')).toBeInTheDocument();
  expect(button('Turn off chat')).toBeEnabled();
});

it.each([['verify', off], ['disable', on]])('shows the load failure when state is unknown after %s', async (action, site) => {
  actions.configureChat.mockRejectedValue(new Error('offline'));
  await shown(site);
  actions.loadWebsiteChat.mockRejectedValue(new Error('offline'));

  if (action === 'verify') {
    fireEvent.click(button('Turn on chat'));
  } else {
    turnOff();
  }

  expect(await screen.findByText(loadFailure)).toBeInTheDocument();
  expect(screen.queryByText(site.origin)).not.toBeInTheDocument();
});

it('ignores a check that settles after unmount', async () => {
  const check = deferred();
  actions.configureChat.mockReturnValue(check.promise);
  const view = await shown(off);
  fireEvent.click(button('Turn on chat'));
  view.unmount();

  await act(async () => check.resolve(null));

  expect(actions.loadWebsiteChat).toHaveBeenCalledTimes(1);
});

function press(name: string) {
  button(name).focus();
  fireEvent.click(button(name));
}

function submit(value: string) {
  fireEvent.change(address(), { target: { value } });
  address().focus();
  fireEvent.submit(address().closest('form')!);
}

it.each([
  ['is refused', () => actions.configureChat.mockResolvedValue(null)],
  ['fails', () => actions.configureChat.mockRejectedValue(new Error('offline'))],
])('moves focus to the website when turning chat on %s', async (_, fail) => {
  fail();
  await shown(off);

  press('Turn on chat');

  await waitFor(() => expect(row(off.origin)).toHaveFocus());
});

it('leaves focus on a control the user moved to during a check', async () => {
  const check = deferred();
  actions.configureChat.mockReturnValue(check.promise);
  await shown(off);
  press('Turn on chat');
  button('Copy file text').focus();

  await act(async () => check.resolve(null));

  expect(screen.getByText(notFound)).toBeInTheDocument();
  expect(button('Copy file text')).toHaveFocus();
});

it.each([
  ['is rejected', () => actions.configureChat.mockResolvedValue(null), notSetUp],
  ['errors', () => actions.configureChat.mockRejectedValue(new Error('offline')), failed],
])('returns focus to the address when adding it %s', async (_, fail, message) => {
  fail();
  await shown();
  actions.loadWebsiteChat.mockResolvedValue(data());

  submit('www.example.org');

  expect(await screen.findByText(message)).toBeInTheDocument();
  expect(address()).toBeEnabled();
  expect(address()).toHaveFocus();
});

it('focuses the address when it is invalid, but not on first load', async () => {
  await shown();

  expect(document.body).toHaveFocus();

  fireEvent.click(button('Continue'));

  expect(address()).toHaveFocus();
});

it('focuses the address after Add another website', async () => {
  await shown(on);

  press('Add another website');

  expect(address()).toHaveFocus();
});

it('announces loading and failure in one region, and keeps focus in the section on retry', async () => {
  actions.loadWebsiteChat.mockResolvedValueOnce(null);
  render(<WebsiteChat />);
  const status = screen.getByRole('status');

  expect(status).toHaveTextContent('Loading...');
  expect(await screen.findByText(loadFailure)).toBe(status);
  expect(document.body).toHaveFocus();

  press('Try again');

  expect(screen.getByRole('group', { name: 'Website chat' })).toHaveFocus();
  expect(status).toHaveTextContent('Loading...');
  expect(await screen.findByText(off.origin)).toBeInTheDocument();
  expect(status).toBeEmptyDOMElement();
});

it.each([
  ['website is no longer approved', { service, sites: [{ ...off, available: false }] }, unapproved],
  ['service is unavailable', { service: null, sites: [{ ...off, available: false }] }, 'Website chat isn\'t available right now.'],
])('adds no message to a failed check when the %s', async (_, after, explanation) => {
  for (const fail of [
    () => actions.configureChat.mockResolvedValue(null),
    () => actions.configureChat.mockRejectedValue(new Error('offline')),
  ]) {
    fail();
    await shown(off);
    actions.loadWebsiteChat.mockResolvedValue(after);

    press('Turn on chat');

    await waitFor(() => expect(row(off.origin)).toHaveFocus());

    expect(screen.getByText(explanation)).toBeInTheDocument();
    expect(screen.queryByText('Checking your website…')).not.toBeInTheDocument();
    expect(screen.queryByText(notFound)).not.toBeInTheDocument();
    expect(screen.queryByText(failed)).not.toBeInTheDocument();

    cleanup();
  }
});
