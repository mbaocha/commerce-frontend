import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { isAbsolute, relative, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

import { loadESLint } from 'eslint';

const manifestPath = 'lint-baseline.json';
const reviewedRules = new Set([
  'antfu/consistent-list-newline',
  'style/indent',
  'style/indent-binary-ops',
  'style/no-multi-spaces',
  'style/no-multiple-empty-lines',
  'style/no-trailing-spaces',
  'style/padded-blocks',
  'test/padding-around-all',
]);

function sourceFingerprint(path, message, lines) {
  if (!reviewedRules.has(message.ruleId) || message.fatal
    || ![1, 2].includes(message.severity) || !message.line || lines?.[message.line - 1] === undefined) {
    return null;
  }

  const before = lines[message.line - 2] ?? null;
  const after = lines[message.line] ?? null;
  const context = [before, lines[message.line - 1], after];
  const hash = createHash('sha256').update(JSON.stringify([
    message.message,
    message.column,
    message.endLine ? message.endLine - message.line : null,
    message.endColumn,
    context,
  ])).digest('hex');
  return JSON.stringify([path, message.ruleId, message.severity, hash]);
}

export function identifyFindings(results, root) {
  return results.flatMap((result) => {
    const path = relative(root, result.filePath).split(sep).join('/');
    if (!path || isAbsolute(path) || path === '..' || path.startsWith('../')) {
      throw new Error('Unexpected path from ESLint');
    }
    const lines = result.source?.split(/\r?\n/);
    return result.messages.map(message => ({
      path,
      message,
      key: sourceFingerprint(path, message, lines),
    }));
  });
}

export function parseManifest(input) {
  const manifest = JSON.parse(input);
  if (manifest.version !== 1 || !Array.isArray(manifest.entries)) {
    throw new Error('Unsupported lint baseline format');
  }
  const entries = new Map();
  for (const [path, rule, severity, hash, count] of manifest.entries) {
    const key = JSON.stringify([path, rule, severity, hash]);
    if (typeof path !== 'string' || !path || path.split('/').includes('..') || isAbsolute(path)
      || !reviewedRules.has(rule) || ![1, 2].includes(severity) || !/^[a-f0-9]{64}$/.test(hash)
      || !Number.isSafeInteger(count) || count < 1 || entries.has(key)) {
      throw new Error('Invalid or duplicate lint baseline entry');
    }
    entries.set(key, count);
  }
  return entries;
}

export function compareFindings(findings, baseline) {
  const remaining = new Map(baseline);
  const blocking = [];
  for (const finding of findings) {
    const allowed = remaining.get(finding.key) ?? 0;
    if (allowed === 0) {
      blocking.push(finding);
    } else if (allowed === 1) {
      remaining.delete(finding.key);
    } else {
      remaining.set(finding.key, allowed - 1);
    }
  }
  return { blocking, stale: remaining };
}

function requireNoGrowth(baseline, baseRef) {
  if (!baseRef) {
    return;
  }
  if (!/^[a-f0-9]{40}$/.test(baseRef)) {
    throw new Error('Invalid lint base revision');
  }
  execFileSync('git', ['cat-file', '-e', `${baseRef}^{commit}`]);
  const tracked = execFileSync('git', ['ls-tree', '--name-only', baseRef, '--', manifestPath], { encoding: 'utf8' });
  // The first baseline enters through independent review.
  if (!tracked.trim()) {
    return;
  }

  const previous = parseManifest(execFileSync('git', ['show', `${baseRef}:${manifestPath}`], { encoding: 'utf8' }));
  for (const [key, count] of baseline) {
    if (count > (previous.get(key) ?? 0)) {
      throw new Error(`Lint baseline grew: ${key}`);
    }
  }
}

async function main() {
  const baseline = parseManifest(readFileSync(manifestPath, 'utf8'));
  requireNoGrowth(baseline, process.env.LINT_BASE_REF);
  const ESLint = await loadESLint({ useFlatConfig: true });
  const eslint = new ESLint();
  const results = await eslint.lintFiles(['.']);
  const findings = identifyFindings(results, process.cwd());
  const { blocking, stale } = compareFindings(findings, baseline);

  for (const { path, message } of blocking) {
    process.stderr.write(`${path}:${message.line ?? 0}:${message.column ?? 0
    } ${message.severity === 2 ? 'error' : 'warning'} ${
      message.ruleId ?? 'unclassified'} ${message.message}\n`);
  }
  for (const [key, count] of stale) {
    process.stderr.write(`Prune ${count} stale allowance(s): ${key}\n`);
  }
  process.stdout.write(`${findings.length - blocking.length} reviewed historical findings, ${
    blocking.length} blocking findings, ${stale.size} stale baseline entries.\n`);
  if (blocking.length || stale.size) {
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
