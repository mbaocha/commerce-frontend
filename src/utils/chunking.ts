const CHUNK_SIZE = 800;
const OVERLAP = 100;
const SEPARATORS = ['\n\n', '\n', '. ', ' '];

export type TextChunk = {
  content: string; // stored in DB, returned to LLM during retrieval
  embedText: string; // context-enriched text used only for embedding
};

// --- Section detection — used as hard anchors and for embedText prefix ---

function isHeading(line: string): boolean {
  const t = line.trim();
  if (!t) {
    return false;
  }
  if (t.endsWith('?') && t.length <= 240) {
    return true;
  }
  if (t.length > 80) {
    return false;
  }
  if (/^#{1,4}\s+\S/.test(t)) {
    return true;
  }
  if (t.length >= 4 && t.length <= 60 && t === t.toUpperCase() && /[A-Z]/.test(t) && !/[,.]$/.test(t)) {
    return true;
  }
  if (/^[A-Z][^.!?]{2,50}:$/.test(t)) {
    return true;
  }
  return false;
}

function cleanHeading(line: string): string {
  return line.trim().replace(/^#+\s*/, '').replace(/:$/, '').trim();
}

type Section = {
  heading: string | null;
  body: string;
};

function detectSections(text: string): Section[] {
  const lines = text.split('\n');
  const sections: Section[] = [];
  let heading: string | null = null;
  let bodyLines: string[] = [];

  for (const line of lines) {
    const startsAnswer = heading?.endsWith('?') && !bodyLines.some(part => part.trim())
      && !line.trim().endsWith('?') && !/^#{1,4}\s/.test(line.trim());
    if (!startsAnswer && isHeading(line)) {
      const body = bodyLines.join('\n').trim();
      if (body) {
        sections.push({ heading, body });
      }
      heading = cleanHeading(line);
      bodyLines = [];
    } else {
      bodyLines.push(line);
    }
  }

  const body = bodyLines.join('\n').trim();
  if (body) {
    sections.push({ heading, body });
  }
  return sections;
}

// --- Recursive splitter ---
// Tries separators in order: paragraph → line → sentence → word.
// Handles mixed content (prose + lists) without needing to classify document type.
// Swap this layer for Unstructured.io element-aware chunking when ready.

function joinedLength(parts: string[], sep: string): number {
  if (parts.length === 0) {
    return 0;
  }
  return parts.reduce((sum, p) => sum + p.length, 0) + sep.length * (parts.length - 1);
}

function mergeSplits(splits: string[], separator: string): string[] {
  const chunks: string[] = [];
  const current: string[] = [];

  for (const split of splits) {
    const wouldBe = joinedLength([...current, split], separator);

    if (wouldBe > CHUNK_SIZE && current.length > 0) {
      const chunk = current.join(separator).trim();
      if (chunk) {
        chunks.push(chunk);
      }

      // Retain trailing pieces that fit within overlap for context continuity
      while (current.length > 1 && joinedLength(current, separator) > OVERLAP) {
        current.shift();
      }
    }

    current.push(split);
  }

  if (current.length > 0) {
    const chunk = current.join(separator).trim();
    if (chunk) {
      chunks.push(chunk);
    }
  }

  return chunks;
}

function splitRecursive(text: string, separators: string[]): string[] {
  const trimmed = text.trim();
  if (trimmed.length <= CHUNK_SIZE) {
    return trimmed ? [trimmed] : [];
  }

  // Find first separator that exists in this text
  let chosenSep = separators[separators.length - 1] ?? '';
  let remainingSeps: string[] = [];

  for (let i = 0; i < separators.length; i++) {
    const separator = separators[i];
    if (separator !== undefined && text.includes(separator)) {
      chosenSep = separator;
      remainingSeps = separators.slice(i + 1);
      break;
    }
  }

  const splits = text.split(chosenSep).filter(s => s.trim().length > 0);
  const goodSplits: string[] = [];
  const result: string[] = [];

  for (const split of splits) {
    if (split.trim().length <= CHUNK_SIZE) {
      goodSplits.push(split);
    } else {
      // Flush accumulated small splits before recursing
      if (goodSplits.length > 0) {
        result.push(...mergeSplits(goodSplits, chosenSep));
        goodSplits.length = 0;
      }
      if (remainingSeps.length > 0) {
        result.push(...splitRecursive(split, remainingSeps));
      } else {
        // No more separators — force-split by character
        for (let i = 0; i < split.length; i += CHUNK_SIZE - OVERLAP) {
          const chunk = split.slice(i, i + CHUNK_SIZE).trim();
          if (chunk) {
            result.push(chunk);
          }
        }
      }
    }
  }

  if (goodSplits.length > 0) {
    result.push(...mergeSplits(goodSplits, chosenSep));
  }

  return result;
}

// --- Public API ---

export function chunkText(text: string, docName?: string): TextChunk[] {
  const normalized = text.replace(/\r\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  if (!normalized) {
    return [];
  }

  const sections = detectSections(normalized);
  const results: TextChunk[] = [];

  for (const section of sections) {
    const rawChunks = splitRecursive(section.body, SEPARATORS);
    for (const body of rawChunks) {
      const content = section.heading ? `${section.heading}\n${body}` : body;
      const prefix = docName ? `[Document: ${docName}]\n` : '';
      results.push({ content, embedText: prefix + content });
    }
  }

  return results;
}
