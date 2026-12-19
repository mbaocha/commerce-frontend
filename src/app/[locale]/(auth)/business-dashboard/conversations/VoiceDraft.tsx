'use client';

import { useEffect, useRef, useState } from 'react';

import { Button } from '@/components/ui/button';
import { recording } from '@/services/chatRecording';

type Options = {
  scope: string;
  allowed: boolean;
  submit: (draft: { scope: string;started: number;text: string;audio: Blob | null }) => void;
};
type Draft = {
  started: number;
  until: number;
  timer: number;
  limit?: number;
  stream?: MediaStream;
  context?: AudioContext;
  node?: AudioWorkletNode;
  url?: string;
  audio?: Blob;
};

function release(draft: Draft) {
  clearTimeout(draft.limit);
  if (draft.node) {
    draft.node.onprocessorerror = null;
    draft.node.port.onmessage = null;
    draft.node.port.postMessage('cancel');
    draft.node.port.close();
    draft.node.disconnect();
    draft.node = undefined;
  }
  if (draft.stream) {
    for (const track of draft.stream.getTracks()) {
      track.onended = null;
      track.onmute = null;
      track.stop();
    }
    draft.stream = undefined;
  }
  if (draft.context) {
    draft.context.onstatechange = null;
    void draft.context.close().catch(() => {});
    draft.context = undefined;
  }
}

export default function VoiceDraft(options: Options) {
  return options.allowed && options.scope ? <Recorder key={options.scope} {...options} /> : null;
}

function Recorder({ scope, submit }: Options) {
  const player = useRef<HTMLAudioElement>(null);
  const active = useRef<Draft | undefined>(undefined);
  const [phase, setPhase] = useState<'idle' | 'starting' | 'recording' | 'stopping' | 'review'>('idle');
  const [status, setStatus] = useState('');
  const [text, setText] = useState('');
  const [verified, setVerified] = useState(false);

  const [captions, setCaptions] = useState<string>();
  useEffect(() => {
    if (!verified || !text.trim()) {
      setCaptions(undefined);
      return;
    }
    const cue = text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replace(/\s+/g, ' ');
    const url = URL.createObjectURL(new Blob([`WEBVTT\n\n00:00.000 --> 00:30.000\n${cue}\n`], { type: 'text/vtt' }));
    setCaptions(url);
    return () => URL.revokeObjectURL(url);
  }, [text, verified]);

  function discard(reason: string) {
    const draft = active.current;
    active.current = undefined;
    if (draft) {
      clearTimeout(draft.timer);
      player.current?.pause();
      release(draft);
      if (draft.url) {
        URL.revokeObjectURL(draft.url);
      }
      draft.audio = undefined;
    }
    setPhase('idle');
    setText('');
    setVerified(false);
    setStatus(reason);
  }

  useEffect(() => {
    const clear = () => discard('');
    window.addEventListener('pagehide', clear);
    return () => {
      window.removeEventListener('pagehide', clear);
      clear();
    };
  }, []);

  function valid(draft: Draft) {
    if (active.current !== draft) {
      return false;
    }
    if (Date.now() >= draft.started + 900000 || performance.now() >= draft.until) {
      discard('Draft expired. Record again or send text.');
      return false;
    }
    return true;
  }

  async function start() {
    if (active.current) {
      return;
    }
    const draft: Draft = { started: Date.now(), until: performance.now() + 900000, timer: 0 };
    active.current = draft;
    draft.timer = window.setTimeout(() => valid(draft) && discard('Draft expired.'), 900000);
    setPhase('starting');
    setStatus('Waiting for microphone access…');
    const fail = () => {
      if (active.current === draft) {
        discard('Recording unavailable or interrupted. Try again or send text.');
      }
    };
    try {
      if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia || !window.AudioWorkletNode) {
        fail();
        return;
      }
      const context = new AudioContext({ sampleRate: 16000 });
      draft.context = context;
      if (context.sampleRate !== 16000) {
        fail();
        return;
      }
      await context.resume();
      if (!valid(draft)) {
        return;
      }
      await context.audioWorklet.addModule('/dialogcart-recorder.js', { credentials: 'omit' });
      if (!valid(draft)) {
        return;
      }
      const stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: { exact: 1 } }, video: false });
      if (!valid(draft)) {
        stream.getTracks().forEach(track => track.stop());
        return;
      }
      draft.stream = stream;
      draft.limit = window.setTimeout(fail, 30000);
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
      const node = new AudioWorkletNode(context, 'dialogcart-recorder', { channelCount: 1, channelCountMode: 'explicit', outputChannelCount: [1] });
      draft.node = node;
      node.onprocessorerror = fail;
      node.port.onmessage = ({ data }) => {
        if (!valid(draft)) {
          return;
        }
        release(draft);
        const audio = data instanceof Float32Array ? recording(data) : null;
        if (data instanceof Float32Array) {
          data.fill(0);
        }
        if (!audio) {
          discard('Record 0.5 to 30 seconds of clear speech. Pause briefly before and after speaking.');
          return;
        }
        draft.audio = audio;
        draft.url = URL.createObjectURL(audio);
        setPhase('review');
        setStatus('Listen and enter a complete transcript. Automatic transcription is unavailable.');
      };
      context.createMediaStreamSource(stream).connect(node).connect(context.destination);
      setPhase('recording');
      setStatus('Recording. Pause briefly before stopping.');
    } catch {
      fail();
    }
  }

  function handoff(voice: boolean) {
    const draft = active.current;
    if (!draft?.audio || !valid(draft) || !text.trim() || !verified) {
      return;
    }
    if (new TextEncoder().encode(text).length > 4096) {
      setStatus('Shorten the recording or send a separate text reply.');
      return;
    }
    const payload = { scope, text, audio: voice ? draft.audio : null, started: draft.started };
    discard('');
    try {
      submit(payload);
    } catch {
      setStatus('Outcome unknown. Check the conversation before sending again.');
    }
  }

  return (
    <section aria-label="Voice reply" className="space-y-3 rounded-lg border p-3">
      <h3 className="font-semibold">Voice reply</h3>
      <p>Record only ordinary information. Your preview stays here until you send. Drafts expire after 15 minutes.</p>
      {phase === 'idle' && <Button type="button" onClick={start}>Record voice reply</Button>}
      {phase === 'recording' && (
        <Button
          type="button"
          onClick={() => {
            const draft = active.current;
            if (draft && valid(draft)) {
              setPhase('stopping');
              draft.node?.port.postMessage('stop');
            }
          }}
        >
          Stop recording
        </Button>
      )}
      <p role="status">{status}</p>
      {phase === 'review' && (
        <>
          <audio ref={player} aria-label="Review voice reply" className="max-w-full" src={active.current?.url} controls controlsList="nodownload">
            <track kind="captions" label="Verified transcript" src={captions} />
          </audio>
          <label className="block">
            Transcript
            <textarea
              className="block w-full border p-2"
              value={text}
              onChange={(e) => {
                setText(e.target.value);
                setVerified(false);
              }}
            />
          </label>
          <label className="block">
            <input type="checkbox" checked={verified} disabled={!text.trim()} onChange={e => setVerified(e.target.checked)} />
            {' '}
            I checked the transcript is complete and accurate.
          </label>
          <div className="flex flex-wrap gap-2">
            <Button type="button" disabled={!verified} onClick={() => handoff(true)}>Send voice and text</Button>
            <Button type="button" disabled={!verified} onClick={() => handoff(false)}>Send text only</Button>
          </div>
        </>
      )}
      {phase !== 'idle' && <Button type="button" variant="outline" onClick={() => discard('Draft discarded.')}>Discard draft</Button>}
    </section>
  );
}
