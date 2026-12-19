import { isIP } from 'node:net';

import { parse } from 'parse5';

export function commerceOrigin() {
  const value = process.env.CHAT_COMMERCE_ORIGIN;
  if (!value || !value.startsWith('https://')) {
    return null;
  }
  try {
    return new URL(value).origin === value ? value : null;
  } catch {
    return null;
  }
}

export function allowedSite(origin: string) {
  const own = commerceOrigin();
  if (!own || origin === own || !process.env.CHAT_INSTALL_ORIGINS?.split(',').includes(origin)) {
    return false;
  }
  try {
    const url = new URL(origin);
    return url.protocol === 'https:' && url.origin === origin && !url.port
      && /^[a-z0-9.-]+\.[a-z]+$/.test(url.hostname) && !isIP(url.hostname);
  } catch {
    return false;
  }
}

export async function boundedText(response: Request | Response, max: number) {
  const reader = response.body?.getReader();
  if (!reader) {
    throw new Error('Missing content');
  }
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let result = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        return result + decoder.decode();
      }
      max -= value.byteLength;
      if (max < 0) {
        throw new Error('Oversize content');
      }
      result += decoder.decode(value, { stream: true });
    }
  } finally {
    await reader.cancel();
  }
}

export async function installed(site: { origin: string; installation: string; revision: string }) {
  if (!allowedSite(site.origin)) {
    return false;
  }
  const signal = AbortSignal.timeout(5000);
  async function read(path: string, type: string, limit: number) {
    const response = await fetch(site.origin + path, {
      signal,
      credentials: 'omit',
      redirect: 'error',
      cache: 'no-store',
    });
    if (response.status !== 200 || response.headers.get('content-type')?.split(';')[0] !== type) {
      await response.body?.cancel();
      throw new Error('Site verification unavailable');
    }
    return boundedText(response, limit);
  }
  try {
    const proof = await read('/.well-known/dialogcart-chat.txt', 'text/plain', 128);
    if (proof.trim() !== `${site.installation}:${site.revision}`) {
      return false;
    }
    const document = parse(await read('/', 'text/html', 524288));
    const stack = [...document.childNodes];
    while (stack.length) {
      const node = stack.pop()!;
      if (!('tagName' in node) || ['noscript', 'template', 'svg', 'math'].includes(node.tagName)) {
        continue;
      }
      if (node.tagName === 'script') {
        const attrs = new Map(node.attrs.map(attr => [attr.name, attr.value]));
        if (attrs.get('src') === `${commerceOrigin()}/dialogcart-chat.js`
          && attrs.get('data-installation') === site.installation && attrs.get('data-revision') === site.revision
          && !attrs.has('type') && !attrs.has('nomodule')) {
          return true;
        }
      }
      for (const child of node.childNodes) {
        stack.push(child);
      }
    }
  } catch {
    return false;
  }
  return false;
}
