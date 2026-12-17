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
  return value.normalize('NFC').replace(new RegExp(`[\\p{White_Space}${String.fromCharCode(28, 29, 30, 31)}]+`, 'gu'), ' ')
    .replace(/^ | $/g, '').toLowerCase();
}
