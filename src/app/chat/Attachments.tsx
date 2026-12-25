'use client';

import { Paperclip } from 'lucide-react';

// ADR-012 5C.1: the files being added to the next message. Names and previews stay in this browser.

export type Picked = {
  upload: string;
  slot: string;
  file: File;
  url?: string;
  id?: string;
  state: 'uploading' | 'ready' | 'failed' | 'again';
  problem?: string;
};

export const MAX_FILES = 3;
export const MAX_BYTES = 5_242_880;

const problems: Record<string, string> = {
  type: 'That file doesn’t match its type.',
  size: 'Files can be up to 5 MB.',
  pixels: 'That image has too many pixels.',
  pages: 'PDFs can have up to 10 pages in one message.',
  text: 'That PDF has too much text.',
  encrypted: 'Password-protected or encrypted PDFs aren’t supported.',
  active: 'PDFs with scripts, actions or embedded files aren’t supported.',
  malformed: 'That file couldn’t be read.',
  quota: 'This chat has reached its file limit.',
  unsupported: 'Use a PDF, PNG or JPEG file. Save HEIC photos as JPEG first.',
  removed: 'That file is no longer available. Add it again.',
};

export const problem = (code: string) => `${problems[code] ?? 'That file couldn’t be added.'} You can type instead.`;

export function Attachments({ canAdd, files, disabled, onPick, onRemove, onRetry }: {
  canAdd: boolean;
  files: Picked[];
  disabled: boolean;
  onPick: (files: File[]) => void;
  onRemove: (item: Picked) => void;
  onRetry: (item: Picked) => void;
}) {
  return (
    <section aria-label="Files">
      <label className="attach" title="Attach a file (PDF, PNG or JPEG, up to 5 MB)">
        <Paperclip size={20} aria-hidden="true" />
        <span className="sr">Attach a file (PDF, PNG or JPEG, up to 5 MB)</span>
        <input
          type="file"
          accept="application/pdf,image/png,image/jpeg"
          multiple
          disabled={disabled || !canAdd || files.length >= MAX_FILES}
          onChange={(event) => {
            const picked = Array.from(event.target.files ?? []);
            event.target.value = '';
            onPick(picked);
          }}
        />
      </label>
      {!!files.length && (
        <ul>
          {files.map(item => (
            <li key={item.upload}>
              {/* eslint-disable-next-line @next/next/no-img-element -- a local blob preview */}
              {item.url && <img src={item.url} alt="" width={40} height={40} />}
              <span>{item.file.name}</span>
              {item.state === 'uploading' && <span role="status">Uploading…</span>}
              {item.problem && <span role="alert">{item.problem}</span>}
              {item.state === 'failed' && !item.problem && <button type="button" disabled={disabled || !canAdd} onClick={() => onRetry(item)}>Retry upload</button>}
              <button type="button" aria-label={`Remove ${item.file.name}`} onClick={() => onRemove(item)}>Remove</button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
