// Only the whole-line emphasis used by Core. Keep the underlying message verbatim.
export function ChatBody({ kind, body }: { kind: string; body: string }) {
  if (kind !== 'ai' || !body.includes('*')) {
    return body;
  }
  const parts = [];
  let offset = 0;
  for (const match of body.matchAll(/^\*[^*\r\n\u2028\u2029]+\*$/gm)) {
    const text = match[0].slice(1, -1);
    if (text.trim() === text) {
      parts.push(body.slice(offset, match.index), <strong key={match.index}>{text}</strong>);
      offset = match.index + match[0].length;
    }
  }
  parts.push(body.slice(offset));
  return parts;
}
