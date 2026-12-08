export function normalizeCategory(value: string): string {
  return value.normalize('NFC').trim().replace(/\s+/gu, ' ');
}

export function categoryKey(value: string): string {
  return normalizeCategory(value).toLowerCase();
}

export function categoryLabel(value: unknown): string | null {
  return typeof value === 'string' && !['', 'uncategorized'].includes(categoryKey(value))
    ? value
    : null;
}

// Match Core's catalogue phrase normalization.
export function servicePhraseKey(value: string): string {
  return value.normalize('NFC').replace(/[\p{White_Space}\u001C-\u001F]+/gu, ' ')
    .replace(/^ | $/g, '').toLowerCase();
}
