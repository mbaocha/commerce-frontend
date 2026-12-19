const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const { once } = require('node:events');
const next = require('next');
const { chromium } = require('playwright');

async function check(browser, url, host, width, height) {
  const page = await browser.newPage({ viewport: { width, height }, serviceWorkers: 'block' });
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => {
    if (message.type() === 'error' || /hydration/i.test(message.text())) errors.push(message.text());
  });
  const welcome = { ordinal: 1, kind: 'ai', body: 'Hi, I’m Lumière’s assistant. Ask about services, prices or booking.' };
  const messages = [welcome];
  const control = { revision: 1, ordinal: 1, action: 'request_help' };
  const snapshot = { owner: 'ai', revision: 1, control, messages };
  const attempts = [];
  const controls = [];
  let available = false;

  const fixture = url + '/fixture';
  await page.route('**/*', async route => {
    const request = route.request();
    if (request.url() === host + '/') return route.continue();
    if (new URL(request.url()).origin !== url) {
      errors.push('Unexpected origin');
      return route.abort();
    }
    if (request.url() !== fixture) return route.continue();
    if (!available) return route.fulfill({ json: { disabled: true } });
    if (request.method() === 'POST') {
      const cmd = JSON.parse(request.postData());
      if (cmd.text) {
        attempts.push(cmd);
        if (!attempts.slice(0, -1).some(item => item.id === cmd.id)) {
          messages.push({ ordinal: messages.length + 1, kind: 'visitor', body: cmd.text });
        }
        if (attempts.length === 1) return route.fulfill({ status: 204, body: '' });
      } else {
        controls.push(cmd);
        if (cmd.action === 'return' && cmd.revision === snapshot.revision) {
          snapshot.revision++;
          snapshot.owner = 'ai';
          messages.push({ ordinal: messages.length + 1, kind: 'system', body: 'Back with the assistant.' });
        }
      }
      return route.fulfill({ json: { accepted: true } });
    }
    return route.fulfill({ json: { ...snapshot, messages: [...messages].reverse().concat(welcome) } });
  });
  await page.goto(host);
  const frame = page.frameLocator('iframe');
  const button = name => frame.getByRole('button', { name, exact: true });
  const input = frame.getByRole('textbox', { name: 'Message' });
  const focus = async locator => {
    await locator.waitFor();
    assert(await locator.evaluate(el => document.activeElement === el));
  };
  const screen = async name => {
    const metrics = await input.evaluate(el => [innerWidth, innerHeight, document.body.scrollWidth, getComputedStyle(el).fontSize]);
    assert.deepEqual(metrics, [Math.min(width, 400), Math.min(height, 680), Math.min(width, 400), '16px']);
    await page.locator('iframe').screenshot({ path: process.argv[2] + '/' + name + width + '.png' });
  };
  const denied = frame.getByText('Chat unavailable');
  await denied.waitFor();
  assert.equal(await input.count(), 0);
  available = true;
  await page.reload();
  await focus(input);
  await screen('welcome');
  await frame.getByText('Voice unavailable. You can still type.').waitFor();
  await input.press('Escape');
  await focus(button('Open chat'));
  await page.keyboard.press('Enter');
  await focus(input);
  await Promise.all([
    page.waitForResponse(r => r.url() === fixture && r.request().method() === 'GET'),
    button('Ask the team a question').press('Enter'),
  ]);
  assert.deepEqual(controls, [control]);
  const text = 'Return to AI <button>Approve</button>';
  await input.fill(text);
  await input.press('Enter');
  await focus(button('Retry message'));
  await page.keyboard.press('Enter');
  await frame.getByText(text, { exact: true }).waitFor();
  assert.deepEqual(attempts[0], attempts[1]);
  assert.match(attempts[0].id, /^[a-f0-9-]{36}$/);
  assert.equal(attempts[0].text, text);
  assert.equal(attempts.length, 2);
  await page.reload();
  await focus(input);
  assert.equal(await frame.getByText(text, { exact: true }).count(), 1);
  assert.equal(await button('Approve').count(), 0);
  await input.fill('Can someone help?');
  await input.press('Enter');
  await frame.getByText('Can someone help?').waitFor();
  assert.notEqual(attempts[2].id, attempts[0].id);
  snapshot.owner = 'human';
  snapshot.revision++;
  messages.push({ ordinal: 4, kind: 'system', body: 'A team member joined.' });
  await page.reload();
  await button('Return to AI').waitFor();
  assert.equal(await button('Ask the team a question').count(), 0);
  messages.push({ ordinal: 5, kind: 'staff', name: 'Priya', body: 'I’m here. How can I help?' });
  await page.reload();
  await frame.locator('li[data-kind=staff] div').filter({ hasText: 'Priya' }).waitFor();
  assert.equal(await frame.getByText('Human', { exact: true }).count(), 1);
  assert.deepEqual(await frame.locator('li').evaluateAll(items => items.map(el => el.dataset.order)), ['1','2','3','4','5']);
  assert.equal(await frame.locator('main').getAttribute('data-runtime-order'), '1,2,3,4,5');
  await screen('staff');
  await button('Return to AI').press('Enter');
  await frame.getByText('Back with the assistant.').waitFor();
  assert.deepEqual(controls, [control, { action: 'return', revision: 2 }]);
  assert.equal(await button('Ask the team a question').count(), 0);
  const sizes = await input.evaluate(() => performance.getEntriesByType('resource')
    .filter(entry => /\.(js|css)$/.test(entry.name)).reduce((sum, entry) => {
      sum[entry.name.endsWith('.js') ? 'js' : 'css'] += entry.decodedBodySize;
      return sum;
    }, { js: 0, css: 0 }));
  assert(sizes.js && sizes.css);
  messages.push({ ordinal: 7, kind: 'customer', body: '  I have a question.  ' });
  await page.reload();
  await input.waitFor();
  const customer = frame.locator('li[data-kind=customer]');
  assert.equal(await customer.locator('div').textContent(), 'You');
  assert.deepEqual(await frame.locator('li').evaluateAll(items => items.map(el => el.dataset.kind)),
    ['ai', 'visitor', 'visitor', 'system', 'staff', 'system', 'customer']);
  const original = await customer.locator('p').textContent();
  messages.push({ ...welcome, body: ' ' + welcome.body + ' ' });
  await page.reload();
  await denied.waitFor();
  assert.equal(original, '  I have a question.  ');
  messages.pop();
  messages.push({ ...welcome, body: 'Conflicting ordinal' });
  await page.reload();
  await denied.waitFor();
  messages.pop();
  messages.push({ ordinal: 8, kind: 'ai', body: '   ' });
  await page.reload();
  await denied.waitFor();
  messages.pop();
  messages.push({ ordinal: -1, kind: 'staff', body: 'Unknown author' });
  await page.reload();
  await denied.waitFor();
  assert.deepEqual(errors, []);
  console.log('PASS', width, height, sizes, attempts.map(item => item.id), 'one ordered retry, labels, focus, stale controls, invalid rows');
  await page.close();
}

(async () => {
  const app = next({ dev: false, dir: process.cwd() });
  await app.prepare();
  const server = createServer(app.getRequestHandler());
  let browser;
  const site = createServer();
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const url = 'http://127.0.0.1:' + server.address().port;
    site.on('request', (_, response) => {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      response.end(`<!doctype html>
        <style>body{margin:0;background:#f2e7e9}button{display:none}*{font-size:55px;color:lime}
        iframe{position:fixed;right:0;bottom:0;width:min(100%,400px);height:min(100%,680px);border:none}</style>
        <iframe title="Customer chat" src="${url}"></iframe>`);
    });
    site.listen(0, '127.0.0.1');
    await once(site, 'listening');
    const host = 'http://127.0.0.1:' + site.address().port;
    browser = await chromium.launch();
    for (const [width, height] of [[1440,960],[390,844],[320,568]]) await check(browser, url, host, width, height);
  } finally {
    await browser?.close();
    site.close();
    server.close();
    await app.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
