// What this browser keeps so that a later "yes" can say nothing was lost since Core's last reply to it.
// Per installation: the chat's slot; one entry, holding that reply (slot, ordinal, others' value) or,
// while a message is out, that message's retry identity in its place; and markers for attempts not yet
// known to have reached Commerce. No message text. Anything unreadable or unwritable means "not
// continuous", and never stops a send.

type Entry = { slot?: string; ordinal?: number; others?: string };
type Place = Entry & {
  retry?: string;
  // What this message was first sent with, and what the reply to it will put in the entry.
  continuous?: boolean;
  sent?: string;
  loaded?: string;
  // Set once the server has identified the input as accepted, or has answered it.
  input?: number;
  revision?: number | null;
  reply?: number;
};
type Marker = { slot: string; retry: string; attempt: string };
type Shown = {
  messages: { ordinal: number; kind: string }[];
  revision: number | null;
  pending?: { retry: string; input: number };
  others?: string;
};

export type Said = { continuous: boolean; others?: string };

const MARKERS = 10;

// `broken`: the entry could not be read or removed; cleared by the reply that rewrites it.
// `stuck`: a previous release's key is still there, so its tabs can still send.
export type Health = { broken: boolean; stuck: boolean };

export function webMemory(installation: string, health: Health) {
  const slotKey = `dc-chat-${installation}`;
  // Tabs opened before the entry existed compare their slot with this key, under this lock name.
  const oldKey = `dc-slot-${installation}`;
  const entryKey = `dc-reply-${installation}`;
  const markerKey = `dc-sent-${installation}`;

  const remove = (name: string) => {
    try {
      localStorage.removeItem(name);
    } catch {
      health.broken = true;
    }
  };

  const entry = (): Place | null => {
    try {
      return JSON.parse(localStorage.getItem(entryKey) ?? 'null');
    } catch {
      health.broken = true;
      return null;
    }
  };

  const save = (value: Place) => {
    try {
      localStorage.setItem(entryKey, JSON.stringify(value));
      return true;
    } catch {
      health.broken = true;
      // A stale value must not stay where this one belongs.
      remove(entryKey);
      return false;
    }
  };

  const markers = (): Marker[] => {
    try {
      const value = JSON.parse(localStorage.getItem(markerKey) ?? '[]');
      return Array.isArray(value) ? value : [];
    } catch {
      return [];
    }
  };

  const keepMarkers = (value: Marker[]) => {
    try {
      localStorage.setItem(markerKey, JSON.stringify(value));
    } catch {}
  };

  const unmark = (done: (marker: Marker) => boolean) => {
    const all = markers();
    const left = all.filter(marker => !done(marker));
    if (left.length !== all.length) {
      keepMarkers(left);
    }
  };

  const report = (slot: string) => {
    const mine = markers().filter(marker => marker.slot === slot).map(({ retry, attempt }) => ({ retry, attempt }));
    return mine.length ? mine : undefined;
  };

  return {
    lock: oldKey,
    slot: () => localStorage.getItem(slotKey) ?? localStorage.getItem(oldKey),
    keep: (slot: string) => localStorage.setItem(slotKey, slot),

    // At the start of every locked action: a tab of the previous release can send only while its key is
    // there, so it is moved and removed, and whatever this browser thought it held goes with it.
    retire() {
      try {
        const old = localStorage.getItem(oldKey);
        health.stuck = false;
        if (old === null) {
          return;
        }
        if (localStorage.getItem(slotKey) === null) {
          localStorage.setItem(slotKey, old);
        }
        localStorage.removeItem(oldKey);
        localStorage.removeItem(entryKey);
        health.stuck = localStorage.getItem(oldKey) !== null || localStorage.getItem(entryKey) !== null;
      } catch {
        health.stuck = true;
      }
    },

    forget() {
      remove(slotKey);
      remove(oldKey);
      remove(entryKey);
    },

    // Before a new message: reads the entry, then leaves this message's retry identity in its place.
    take(slot: string, retry: string, latest: Shown): Said {
      const held = entry();
      const continuous = !health.broken && !health.stuck && held?.slot === slot && Number.isSafeInteger(held.ordinal)
        && held.ordinal === latest.messages.at(-1)?.ordinal;
      const others = continuous && typeof held!.others === 'string' ? held!.others : undefined;
      return save({ slot, retry, continuous, sent: others, loaded: latest.others })
        ? { continuous, others }
        : { continuous: false };
    },

    // A same-identity retry repeats what it was first sent with only while the entry's place is still its own.
    again(slot: string, retry: string): Said {
      const held = entry();
      return !health.broken && !health.stuck && held?.slot === slot && held.retry === retry && held.continuous === true && typeof held.sent === 'string'
        ? { continuous: true, others: held.sent }
        : { continuous: false };
    },

    // Stored before a send. Returns this attempt and the earlier ones to report with it.
    mark(slot: string, retry: string) {
      const earlier = report(slot);
      const attempt = crypto.randomUUID();
      keepMarkers([...markers().filter(marker => marker.retry !== retry), { slot, retry, attempt }].slice(-MARKERS));
      return { attempt, markers: earlier };
    },

    report,

    // A receipt for this browser's own message.
    receipt(slot: string, retry: string, result: { input: number; revision: number; reply: number | null }) {
      if (result.reply !== null) {
        unmark(marker => marker.retry === retry);
      }
      const held = entry();
      if (held?.slot === slot && held.retry === retry) {
        save({ ...held, input: result.input, revision: result.revision, reply: result.reply ?? undefined });
      }
    },

    // Attempts Commerce says it has recorded.
    confirmed(attempts?: string[]) {
      if (attempts) {
        unmark(marker => attempts.includes(marker.attempt));
      }
    },

    // Every history this page loads. Writes the entry once the reply to this browser's most recent new
    // message is shown; no other reply does.
    shown(slot: string, latest: Shown) {
      const held = entry();
      if (!held?.retry || held.slot !== slot) {
        return;
      }
      if (latest.pending?.retry === held.retry) {
        save({ ...held, input: latest.pending.input, revision: latest.revision });
        return;
      }
      let reply = latest.messages.find(row => row.ordinal === held.reply);
      if (!held.reply && held.input && latest.revision === held.revision) {
        const next = latest.messages.find(row => row.ordinal > held.input!);
        reply = next?.kind === 'ai' || next?.kind === 'system' ? next : undefined;
      }
      if (!reply) {
        return;
      }
      unmark(marker => marker.retry === held.retry);
      // Without the value saved before the send there is nothing to put beside the reply.
      if (held.loaded !== undefined && save({ slot, ordinal: reply.ordinal, others: held.loaded })) {
        health.broken = false;
      }
    },
  };
}
