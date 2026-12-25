'use client';

import { Mic } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';

import { recording } from '@/services/chatRecording';

// ADR-012 5B: record, preview, send or discard one voice message. The page owns the recording once it
// exists, so sending and checking it never depend on this panel offering a new one.
export type Clip = {
  slot: string;
  retry: string;
  supersedes?: string;
  audio: Blob;
  url: string;
  // `retry`: nothing was reserved, so the same identity may be sent again. `unsaved`: the server holds no
  // message for it. `unknown`: it may; only asking can tell.
  state: 'draft' | 'retry' | 'unknown' | 'unsaved';
  sent?: boolean;
};

// 60 s at 16 kHz. Recording stops half a second early: the worklet discards everything on overflow.
const SAMPLES = 960_000;
const STOP_AFTER = 59_500;
const RULES = 'Record 0.5 to 60 seconds of clear speech. Pause briefly before and after speaking.';

type Capture = { limit?: number; stream?: MediaStream; context?: AudioContext; node?: AudioWorkletNode };

function release(capture: Capture) {
  clearTimeout(capture.limit);
  if (capture.node) {
    capture.node.onprocessorerror = null;
    capture.node.port.onmessage = null;
    capture.node.port.postMessage('cancel');
    capture.node.port.close();
    capture.node.disconnect();
  }
  for (const track of capture.stream?.getTracks() ?? []) {
    track.onended = null;
    track.onmute = null;
    track.stop();
  }
  if (capture.context) {
    capture.context.onstatechange = null;
    void capture.context.close().catch(() => {});
  }
}

type Props = {
  offered: boolean;
  clip?: Clip;
  busy: boolean;
  blocked: boolean;
  onRecorded: (audio: Blob) => void;
  onSend: () => void;
  onCheck: () => void;
  onDiscard: () => void;
};

export function VoiceMessage({ offered, clip, busy, blocked, onRecorded, onSend, onCheck, onDiscard }: Props) {
  const active = useRef<Capture | undefined>(undefined);
  const [phase, setPhase] = useState<'idle' | 'starting' | 'recording' | 'stopping'>('idle');
  const [note, setNote] = useState('');

  function stopCapture(reason: string) {
    const capture = active.current;
    active.current = undefined;
    if (capture) {
      release(capture);
    }
    setPhase('idle');
    setNote(reason);
  }

  // Leaving the panel turns the microphone off.
  useEffect(() => {
    const clear = () => stopCapture('');
    window.addEventListener('pagehide', clear);
    return () => {
      window.removeEventListener('pagehide', clear);
      const capture = active.current;
      active.current = undefined;
      if (capture) {
        release(capture);
      }
    };
  }, []);
  useEffect(() => {
    if (!offered) {
      stopCapture('');
    }
  }, [offered]);

  async function start() {
    if (active.current) {
      return;
    }
    const capture: Capture = {};
    active.current = capture;
    setPhase('starting');
    setNote('Waiting for microphone access…');
    const current = () => active.current === capture;
    const fail = () => {
      if (current()) {
        stopCapture('Recording unavailable or interrupted. Try again or type.');
      }
    };
    try {
      if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia || !window.AudioWorkletNode) {
        fail();
        return;
      }
      const context = new AudioContext({ sampleRate: 16000 });
      capture.context = context;
      if (context.sampleRate !== 16000) {
        fail();
        return;
      }
      await context.resume();
      if (!current()) {
        return;
      }
      await context.audioWorklet.addModule('/dialogcart-recorder.js', { credentials: 'omit' });
      if (!current()) {
        return;
      }
      const stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: { exact: 1 } }, video: false });
      if (!current()) {
        stream.getTracks().forEach(track => track.stop());
        return;
      }
      capture.stream = stream;
      const [track] = stream.getAudioTracks();
      if (!track || stream.getTracks().length !== 1 || track.muted || track.readyState !== 'live' || context.state !== 'running') {
        fail();
        return;
      }
      track.onmute = fail;
      track.onended = fail;
      context.onstatechange = () => {
        if (context.state !== 'running') {
          fail();
        }
      };
      const node = new AudioWorkletNode(context, 'dialogcart-recorder', { channelCount: 1, channelCountMode: 'explicit', outputChannelCount: [1], processorOptions: { max: SAMPLES } });
      capture.node = node;
      node.onprocessorerror = fail;
      node.port.onmessage = ({ data }) => {
        if (!current()) {
          return;
        }
        const audio = data instanceof Float32Array ? recording(data, SAMPLES) : null;
        if (data instanceof Float32Array) {
          data.fill(0);
        }
        stopCapture(audio ? '' : RULES);
        if (audio) {
          onRecorded(audio);
        }
      };
      context.createMediaStreamSource(stream).connect(node).connect(context.destination);
      capture.limit = window.setTimeout(stop, STOP_AFTER);
      setPhase('recording');
      setNote('Recording. Pause briefly before stopping.');
    } catch {
      fail();
    }
  }

  function stop() {
    const capture = active.current;
    if (capture?.node) {
      clearTimeout(capture.limit);
      setPhase('stopping');
      capture.node.port.postMessage('stop');
    }
  }

  return (
    <section aria-label="Voice message" className="voice" data-active={phase !== 'idle' || !!clip || !!note || undefined}>
      {note && <p role="status">{note}</p>}
      {!clip && offered && phase === 'idle' && <button type="button" className="record" aria-label="Record voice message" title="Record voice message" disabled={busy || blocked} onClick={start}><Mic size={20} aria-hidden="true" /></button>}
      {phase === 'recording' && <button type="button" onClick={stop}>Stop recording</button>}
      {phase !== 'idle' && <button type="button" onClick={() => stopCapture('')}>Cancel recording</button>}
      {clip && (
        <>
          <audio aria-label="Your recording" src={clip.url} controls controlsList="nodownload">
            <track kind="captions" />
          </audio>
          {clip.state === 'draft' && <button type="button" disabled={busy || blocked} onClick={onSend}>Send voice message</button>}
          {clip.state === 'retry' && <button type="button" disabled={busy || blocked} onClick={onSend}>Try again</button>}
          {clip.state === 'unsaved' && <button type="button" disabled={busy || blocked} onClick={onSend}>Send again</button>}
          {clip.state === 'unknown' && <button type="button" disabled={busy} onClick={onCheck}>Check again</button>}
          <button type="button" disabled={busy} onClick={onDiscard}>Discard recording</button>
        </>
      )}
    </section>
  );
}
