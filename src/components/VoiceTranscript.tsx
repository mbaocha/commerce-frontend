'use client';

import { useEffect, useState } from 'react';

import type { VoiceStatus } from '@/services/chatVoice';

export function VoiceTranscript({ voice }: { voice: VoiceStatus }) {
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

  return (
    <small className="block text-sm" role="status">
      <strong>Voice transcript</strong>
      {' · '}
      {expired
        ? 'Recording expired'
        : voice.unavailable
          ? 'Recording unavailable'
          : (
              <>
                {'Text only here. Recording expires '}
                <time dateTime={new Date(end).toISOString()}>{new Date(end).toLocaleString()}</time>
              </>
            )}
    </small>
  );
}
