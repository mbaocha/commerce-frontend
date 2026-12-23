import { Buffer } from 'node:buffer';

// ADR-012 5C.1: an in-memory versioned bucket standing in for the storage child only. It sits below the
// storage match and `purge`, which tests always run unchanged.
type Version = { id: string; data: Buffer; type: string; modified: number };

const objects = new Map<string, Version[]>();
let sequence = 0;

export const memory = {
  objects,
  calls: [] as { action: string; key: string }[],
  pageSize: 1000,
  onPut: undefined as ((key: string) => unknown) | undefined,
  onRemove: undefined as ((key: string) => unknown) | undefined,
  onGet: undefined as ((key: string) => unknown) | undefined,
  reset() {
    objects.clear();
    memory.calls.length = 0;
    memory.pageSize = 1000;
    memory.onPut = undefined;
    memory.onRemove = undefined;
    memory.onGet = undefined;
  },
  write(key: string, data: Buffer, type = 'application/octet-stream', modified = Date.now()) {
    objects.set(key, [{ id: `v${String(++sequence).padStart(8, '0')}`, data: Buffer.from(data), type, modified }, ...objects.get(key) ?? []]);
  },
  // Everything stored, to compare before and after.
  snapshot: () => JSON.stringify([...objects].sort().map(([key, versions]) => [key, versions.map(version => version.id)])),
  count: (action: string) => memory.calls.filter(call => call.action === action).length,
  async object(action: 'put' | 'get' | 'list' | 'remove', key: string, input?: Buffer, extra: string[] = []) {
    memory.calls.push({ action, key });
    if (action === 'put') {
      await memory.onPut?.(key);
      memory.write(key, input!, extra[0]);
      return Buffer.from('');
    }
    if (action === 'get') {
      await memory.onGet?.(key);
      const found = objects.get(key)?.[0];
      if (!found) {
        throw new Error('Storage object get failed');
      }
      return Buffer.from(found.data);
    }
    if (action === 'remove') {
      const skip = await memory.onRemove?.(key);
      const gone = new Set(JSON.parse(String(input)) as string[]);
      const left = (objects.get(key) ?? []).filter(version => skip === true || !gone.has(version.id));
      if (left.length) {
        objects.set(key, left);
      } else {
        objects.delete(key);
      }
      return Buffer.from('');
    }
    const all = [...objects].filter(([name]) => name.startsWith(key)).sort(([a], [b]) => a.localeCompare(b))
      .flatMap(([name, versions]) => versions.map(version => [name, version.id, version.modified] as const));
    const [afterKey, afterId] = extra;
    const rest = afterKey === undefined ? all : all.slice(all.findIndex(([name, id]) => name === afterKey && id === afterId) + 1);
    const page = rest.slice(0, memory.pageSize);
    const last = page.at(-1);
    return Buffer.from(JSON.stringify({ versions: page, next: rest.length > page.length ? [last![0], last![1]] : null }));
  },
};
