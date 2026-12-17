import type { Buffer } from 'node:buffer';

export async function extractText(buffer: Buffer, fileType: string): Promise<string> {
  switch (fileType) {
    case 'pdf': {
      const { extractText } = await import('unpdf');
      const { text } = await extractText(new Uint8Array(buffer));
      return Array.isArray(text) ? text.join('\n') : (text as string);
    }
    case 'docx': {
      const mammoth = await import('mammoth');
      const result = await mammoth.extractRawText({ buffer });
      return result.value;
    }
    case 'txt': {
      return buffer.toString('utf-8');
    }
    default:
      throw new Error(`Unsupported file type: ${fileType}`);
  }
}
