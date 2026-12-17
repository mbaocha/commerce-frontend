import fs from 'node:fs';
import path from 'node:path';

import { parse } from 'dotenv';
import type { Browser } from 'playwright-core';

const hosted = process.argv.includes('--ci');
const BASE_URL = process.env.E2E_BASE_URL ?? 'http://localhost:3000';
const STORAGE_STATE_PATH = path.resolve(
  process.env.E2E_STORAGE_STATE_PATH ?? 'tests/e2e/.auth/storageState.json',
);

async function saveSandboxAuthState() {
  const base = new URL(BASE_URL);
  if (base.protocol !== 'http:' || !['localhost', '127.0.0.1'].includes(base.hostname)
    || base.username || base.password || !process.env.E2E_STORAGE_STATE_PATH) {
    throw new Error('Sandbox login requires a loopback URL and an explicit private storage state path.');
  }

  const workspace = path.dirname(await fs.promises.realpath(process.cwd()));
  const isWorkspacePath = (candidate: string) => candidate === workspace || candidate.startsWith(workspace + path.sep);
  const outputDirectory = path.dirname(STORAGE_STATE_PATH);
  if (isWorkspacePath(outputDirectory)) {
    throw new Error('Save sandbox sessions outside the workspace.');
  }
  await fs.promises.mkdir(outputDirectory, { recursive: true, mode: 0o700 });
  const resolvedOutputDirectory = await fs.promises.realpath(outputDirectory);
  if (isWorkspacePath(resolvedOutputDirectory)
    || (await fs.promises.stat(resolvedOutputDirectory)).mode & 0o077) {
    throw new Error('Sandbox session output directory must be private and outside the workspace.');
  }

  const settings = hosted
    ? {
        USER: process.env.E2E_CLERK_USER,
        PWD: process.env.E2E_CLERK_PASSWORD,
        CLERK_SECRET_KEY: process.env.CLERK_SECRET_KEY,
        NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY,
      }
    : parse(await fs.promises.readFile('.env.local', 'utf8'));
  if (!settings.USER || !settings.PWD || !settings.CLERK_SECRET_KEY?.startsWith('sk_test_')
    || !settings.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY?.startsWith('pk_test_')) {
    throw new Error('Sandbox login requires USER, PWD and Clerk test keys in .env.local.');
  }
  const expectedUser = process.env.E2E_CLERK_USER_ID;
  const expectedOrg = process.env.E2E_CLERK_ORG_ID;
  if (hosted && (!expectedUser?.startsWith('user_') || !expectedOrg?.startsWith('org_'))) {
    throw new Error('Expected a dedicated Clerk test user and organization.');
  }
  delete process.env.E2E_CLERK_USER;
  delete process.env.E2E_CLERK_PASSWORD;
  delete process.env.DEBUG;
  delete process.env.PWDEBUG;
  const { chromium } = await import('@playwright/test');
  const executablePath = process.env.E2E_CHROMIUM_EXECUTABLE;
  const browser = await chromium.launch({ headless: true, chromiumSandbox: true, executablePath });
  try {
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.goto(new URL('/sign-in', base).toString(), { waitUntil: 'domcontentloaded', timeout: 90_000 });
    const requireLocalPage = () => {
      if (new URL(page.url()).origin !== base.origin) {
        throw new Error('Unexpected sign-in origin.');
      }
    };
    requireLocalPage();
    const identifier = page.locator('input[name="identifier"]');
    await identifier.waitFor({ timeout: 30_000 });
    await page.waitForFunction(({ origin, key }) => {
      const clerk = (window as Window & { Clerk?: { publishableKey?: string } }).Clerk;
      return window.location.origin === origin && clerk?.publishableKey === key;
    }, { origin: base.origin, key: settings.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY }, { timeout: 15_000 });
    requireLocalPage();
    await identifier.fill(settings.USER);
    const password = page.locator('input[name="password"]');
    if (!await password.isVisible()) {
      await page.getByRole('button', { name: /^continue$/i }).click();
      await password.waitFor({ timeout: 20_000 });
    }
    requireLocalPage();
    await password.fill(settings.PWD);
    await page.getByRole('button', { name: /^continue$/i }).click();
    await page.waitForFunction((origin) => {
      const clerk = (window as Window & { Clerk?: { session?: { status?: string } } }).Clerk;
      return window.location.origin === origin && clerk?.session?.status === 'active';
    }, base.origin, { timeout: 45_000 });

    if (hosted) {
      requireLocalPage();
      const authorized = await page.evaluate(({ expectedUser, expectedOrg, key }) => {
        const clerk = (window as Window & { Clerk?: {
          publishableKey?: string;
          session?: { status?: string; user?: { id?: string } };
          organization?: { id?: string };
          user?: { id?: string; organizationMemberships?: { organization: { id: string }; role: string }[] };
        }; }).Clerk;
        return clerk?.publishableKey === key && clerk?.session?.status === 'active'
          && clerk.session.user?.id === expectedUser && clerk.user?.id === expectedUser
          && clerk.organization?.id === expectedOrg
          && clerk.user?.organizationMemberships?.some(m => m.organization.id === expectedOrg && m.role === 'org:admin');
      }, { expectedUser, expectedOrg, key: settings.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY });
      if (!authorized) {
        throw new Error('Unexpected Clerk test identity or active organization.');
      }
    }
    const state = await context.storageState();
    await fs.promises.writeFile(STORAGE_STATE_PATH, JSON.stringify(state), { flag: 'wx', mode: 0o600 });
    console.log('Sandbox Clerk session saved. Verify its operator role before making any writes.');
  } finally {
    await browser.close();
  }
}

async function main() {
  let browser: Browser | null = null;

  try {
    const { chromium } = await import('@playwright/test');
    browser = await chromium.launch({ headless: false });
    const context = await browser.newContext();
    const page = await context.newPage();

    await fs.promises.mkdir(path.dirname(STORAGE_STATE_PATH), { recursive: true });

    console.log('');
    console.log('🔐 Playwright Auth Setup');
    console.log('──────────────────────────');
    console.log(`Opening ${BASE_URL} so you can sign in manually.`);
    console.log('1. Complete the Clerk sign-in flow in the launched browser.');
    console.log('2. Once you land on any authenticated page, return here and press Enter.');
    console.log('');

    await page.goto(BASE_URL, { waitUntil: 'networkidle' });

    await new Promise<void>((resolve) => {
      process.stdin.resume();
      process.stdin.setEncoding('utf8');
      process.stdin.once('data', () => {
        process.stdin.pause();
        resolve();
      });
    });

    await context.storageState({ path: STORAGE_STATE_PATH });

    console.log('✅ Session saved to', STORAGE_STATE_PATH);
  } finally {
    await browser?.close().catch(() => {});
  }
}

const sandbox = hosted || process.argv.includes('--sandbox');
(sandbox ? saveSandboxAuthState() : main())
  .then(() => {
    process.exit(0);
  })
  .catch((error) => {
    if (sandbox) {
      console.error('Could not save a sandbox Clerk session. Check local sign-in availability, browser configuration and whether Clerk requires an interactive step.');
    } else {
      console.error('Failed to save auth state:', error);
    }
    process.exit(1);
  });
