import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { it } from 'node:test';

import { compareFindings, identifyFindings, parseManifest } from './lint-baseline.mjs';

const ruleId = 'style/indent';
const diagnostic = { ruleId, severity: 1, line: 2, column: 1, message: 'Indentation' };

function identify(message = diagnostic, source = 'before\nbody\nafter', file = 'src/example.ts') {
  return identifyFindings([{ filePath: resolve(file), source, messages: [message] }], process.cwd())[0];
}

it('consumes each reviewed fingerprint once and permits an unrelated line shift', () => {
  const original = identify();
  const baseline = new Map([[original.key, 1]]);
  const shifted = identify({ ...diagnostic, line: 3 }, 'inserted\nbefore\nbody\nafter');
  assert.equal(compareFindings([shifted], baseline).blocking.length, 0);
  assert.equal(compareFindings([shifted, shifted], baseline).blocking.length, 1);
  assert.equal(compareFindings([], baseline).stale.size, 1);
});

it('blocks severity increases, different source contexts and different paths', () => {
  const baseline = new Map([[identify().key, 1]]);
  const findings = [
    identify({ ...diagnostic, severity: 2 }),
    identify(diagnostic, 'before\nchanged\nafter'),
    identify(diagnostic, undefined, 'src/other.ts'),
  ];
  assert.deepEqual(compareFindings(findings, baseline).blocking, findings);
});

it('never accepts fatal or unreviewed findings and rejects an invalid manifest', () => {
  const findings = [
    identify({ ...diagnostic, fatal: true }),
    identify({ ...diagnostic, ruleId: 'no-console' }),
    identify(diagnostic, 'before'),
  ];
  assert.equal(compareFindings(findings, new Map()).blocking.length, 3);
  const [path, , severity, hash] = JSON.parse(identify().key);
  assert.throws(() => parseManifest(JSON.stringify({
    version: 1,
    entries: [[path, 'no-console', severity, hash, 1]],
  })));
});
