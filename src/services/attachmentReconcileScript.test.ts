// @vitest-environment node
import process from 'node:process';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// ADR-012 5D: the exit code of the reconcile script, with the service result and database stubbed.
const { reconcile, end } = vi.hoisted(() => ({ reconcile: vi.fn(), end: vi.fn() }));
vi.mock('@next/env', () => ({ loadEnvConfig: vi.fn() }));
vi.mock('@/libs/DB', () => ({ connection: { end } }));
vi.mock('@/services/attachmentReconcile', () => ({ initStorage: vi.fn(), reconcileAttachments: reconcile }));

const complete = { matched: true, erasure_outstanding: 0, offboarding_outstanding: 0, sensitive_outstanding: 0 };

describe('reconcile-chat-attachments exit code', () => {
  const { argv, exitCode } = process;

  beforeEach(() => {
    vi.resetModules();
    end.mockClear();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    process.argv = [argv[0]!, 'reconcile-chat-attachments.ts'];
    process.exitCode = undefined;
  });

  // The test worker must not inherit the script's failure.
  afterEach(() => {
    process.argv = argv;
    process.exitCode = exitCode;
    vi.restoreAllMocks();
  });

  it.each([
    ['everything is complete', {}, undefined],
    ['an erased file remains', { erasure_outstanding: 1 }, 1],
    ['an offboarded file remains', { offboarding_outstanding: 1 }, 1],
    ['a sensitive file remains', { sensitive_outstanding: 1 }, 1],
    ['storage does not match', { matched: false }, 1],
  ])('when %s', async (_, change, expected) => {
    reconcile.mockResolvedValue({ ...complete, ...change });

    await import('../../scripts/reconcile-chat-attachments');
    // The script closes the pool last, after it has set its exit code.
    await vi.waitFor(() => expect(end).toHaveBeenCalled());

    expect(process.exitCode).toBe(expected);
  });
});
