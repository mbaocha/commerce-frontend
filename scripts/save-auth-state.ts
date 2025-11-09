import { chromium } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import type { Browser } from 'playwright-core';

const BASE_URL = process.env.E2E_BASE_URL ?? 'http://localhost:3000';
const STORAGE_STATE_PATH = path.resolve(
  process.env.E2E_STORAGE_STATE_PATH ?? 'tests/e2e/.auth/storageState.json',
);

async function main() {
  let browser: Browser | null = null;

  try {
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

main()
  .then(() => {
    process.exit(0);
  })
  .catch((error) => {
    console.error('Failed to save auth state:', error);
    process.exit(1);
  });
