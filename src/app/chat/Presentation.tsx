'use client';

// Presentation only: no requests and no storage. `Widget` in page.tsx owns the chat.

import { MoreVertical } from 'lucide-react';
import type { ReactNode, RefObject } from 'react';
import { useLayoutEffect } from 'react';

export function ChatHeader({ name, state, onClose }: { name: string; state: string; onClose?: () => void }) {
  return (
    <header>
      <span aria-hidden="true">{Array.from(name)[0]}</span>
      <div>
        <strong>{name}</strong>
        <small>{state}</small>
      </div>
      {onClose && <button type="button" aria-label="Close chat" onClick={onClose}>×</button>}
    </header>
  );
}

// A native disclosure. It holds plain actions only, never a dialog.
export function ChatMenu({ children }: { children: ReactNode }) {
  return (
    <details className="menu">
      <summary aria-label="Chat options" title="Chat options"><MoreVertical size={20} aria-hidden="true" /></summary>
      <div>{children}</div>
    </details>
  );
}

export function Starters({ heading, hint, items, onPick }: {
  heading?: string;
  hint?: string;
  items: ReadonlyArray<readonly [label: string, draft: string]>;
  onPick: (draft: string) => void;
}) {
  return (
    <section className="starters" aria-label="Start a message">
      {heading && <strong>{heading}</strong>}
      {hint && <p>{hint}</p>}
      {items.map(([label, draft]) => (
        <button key={label} type="button" className="control" onClick={() => onPick(draft)}>{label}</button>
      ))}
    </section>
  );
}

export function Composer({ input, value, readOnly, describedBy, onChange, onSubmit, files, tools, action }: {
  input: RefObject<HTMLTextAreaElement>;
  value: string;
  readOnly: boolean;
  describedBy?: string;
  onChange: (value: string) => void;
  onSubmit: () => void;
  files: ReactNode;
  tools: ReactNode;
  action: ReactNode;
}) {
  // Grows with the text; the stylesheet caps the height.
  useLayoutEffect(() => {
    const field = input.current;
    if (field) {
      field.style.height = 'auto';
      if (field.scrollHeight) {
        field.style.height = `${field.scrollHeight}px`;
      }
    }
  }, [input, value]);

  return (
    <form
      className="composer"
      onSubmit={(event) => {
        event.preventDefault();
        onSubmit();
      }}
    >
      {files}
      <textarea
        ref={input}
        rows={1}
        aria-label="Message"
        aria-describedby={describedBy}
        placeholder="Write a message…"
        maxLength={4096}
        value={value}
        readOnly={readOnly}
        onChange={event => onChange(event.target.value)}
        onKeyDown={(event) => {
          // Shift+Enter adds a line; Enter that confirms IME composition belongs to the IME.
          if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing && event.keyCode !== 229) {
            event.preventDefault();
            onSubmit();
          }
        }}
      />
      <div className="tools">
        {tools}
        <span className="end">{action}</span>
      </div>
    </form>
  );
}
