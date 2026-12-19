'use client';

import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState } from 'react';

import type { VoiceStatus } from '@/services/chatVoice';

type Locator = { revision: number;ordinal: number } & (
  { installation: string;origin: string;slot: string } |
  { user: string;org: string;grant: string;conversation: string }
);

type Resolver = (target: Locator, signal: AbortSignal, revoke: () => void) => Promise<{ audio: Blob;until: number } | null>;
export const PlaybackContext = createContext<Resolver | null>(null);

function Player({ resolve, locator, end }: { resolve: Resolver;locator: Locator;end: number }) {
  const stop = useRef<(() => void) | null>(null);
  const [status, setStatus] = useState('');
  const [active, setActive] = useState(false);
  useLayoutEffect(() => {
    const close = () => stop.current?.();
    window.addEventListener('pagehide', close);
    return () => {
      window.removeEventListener('pagehide', close);
      close();
    };
  }, [resolve]);

  async function play() {
    if (stop.current || Date.now() >= end) {
      return;
    }
    const request = new AbortController();
    const start = Date.now();
    const tick = performance.now();
    let until = Math.min(start + 300000, end);
    let player: HTMLAudioElement | undefined;
    let url: string | undefined;
    let timer: number;
    const failure = 'Playback unavailable. You can still read the transcript.';
    function close(reason = '') {
      if (request.signal.aborted) {
        return;
      }
      request.abort();
      stop.current = null;
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', check);
      if (player) {
        player.onended = null;
        player.onerror = null;
        player.pause();
        player.removeAttribute('src');
        player.load();
      }
      if (url) {
        URL.revokeObjectURL(url);
      }
      setActive(false);
      setStatus(reason);
    }
    function check() {
      if (request.signal.aborted) {
        return false;
      }
      clearTimeout(timer);
      const remaining = until - Math.max(Date.now(), start + performance.now() - tick);
      if (remaining <= 0) {
        close(failure);
        return false;
      }
      timer = window.setTimeout(check, Math.min(1000, remaining));
      return true;
    }
    stop.current = close;
    setActive(true);
    setStatus('Checking playback access…');
    document.addEventListener('visibilitychange', check);
    try {
      if (!check()) {
        return;
      }
      const grant = await resolve(locator, request.signal, () => close(failure));
      if (!grant || !Number.isSafeInteger(grant.until) || grant.until > until
        || !(grant.audio instanceof Blob) || grant.audio.type !== 'audio/wav'
        || grant.audio.size < 16044 || grant.audio.size > 960044) {
        close(failure);
        return;
      }
      until = grant.until;
      if (!check()) {
        return;
      }
      url = URL.createObjectURL(grant.audio);
      player = new Audio(url);
      player.onended = () => close();
      player.onerror = () => close(failure);
      await player.play();
      if (check()) {
        setStatus('Playing voice reply');
      }
    } catch {
      close(failure);
    }
  }

  return (
    <span className="block">
      <button className="min-h-11 underline" type="button" onClick={() => active ? stop.current?.() : void play()}>{active ? 'Stop playback' : 'Play voice reply'}</button>
      <span className="block" role="status">{status}</span>
    </span>
  );
}

export function VoiceTranscript({ voice, locator }: { voice: VoiceStatus;locator?: Locator }) {
  const resolve = useContext(PlaybackContext);
  const end = voice.expires * 1000;
  const [expired, setExpired] = useState(() => Date.now() >= end);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    function update() {
      clearTimeout(timer);
      const remaining = end - Date.now();
      setExpired(remaining <= 0);
      if (remaining > 0) {
        timer = setTimeout(update, Math.min(remaining, 60000));
      }
    }
    update();
    document.addEventListener('visibilitychange', update);
    return () => {
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', update);
    };
  }, [end]);

  const playable = process.env.NODE_ENV !== 'production' && resolve && locator && !expired && !voice.unavailable;
  return (
    <>
      <small className="block text-sm" role="status">
        <strong>Voice transcript</strong>
        {' · '}
        {expired
          ? 'Recording expired'
          : voice.unavailable
            ? 'Recording unavailable'
            : (
                <>
                  {playable ? 'Recording expires ' : 'Text only here. Recording expires '}
                  <time dateTime={new Date(end).toISOString()}>{new Date(end).toLocaleString()}</time>
                </>
              )}
      </small>
      {playable && (
        <Player key={JSON.stringify([locator, end])} resolve={resolve} locator={locator} end={end} />
      )}
    </>
  );
}
