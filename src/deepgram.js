// Deepgram: live speech-to-text over WebSocket, and text-to-speech over HTTP (streamed).
import WebSocket from 'ws';

const KEY = () => process.env.DEEPGRAM_API_KEY;

/**
 * Open a live transcription socket.
 * audio: { encoding: 'mulaw' | 'linear16', sample_rate: number }
 * handlers: { onInterim(text), onFinal(text, speechFinal), onUtteranceEnd(), onError(err) }
 */
export function openStt(audio, handlers) {
  const params = new URLSearchParams({
    model: process.env.DEEPGRAM_STT_MODEL || 'nova-3',
    language: 'en-US',
    encoding: audio.encoding,
    sample_rate: String(audio.sample_rate),
    channels: '1',
    interim_results: 'true',
    smart_format: 'true',
    endpointing: '350',
    utterance_end_ms: '1000',
    vad_events: 'true',
  });
  const ws = new WebSocket(`wss://api.deepgram.com/v1/listen?${params}`, { headers: { Authorization: `Token ${KEY()}` } });
  const backlog = [];
  let keepAlive;

  ws.on('open', () => {
    for (const b of backlog.splice(0)) ws.send(b);
    keepAlive = setInterval(() => ws.readyState === 1 && ws.send(JSON.stringify({ type: 'KeepAlive' })), 8000);
  });
  ws.on('message', raw => {
    let d; try { d = JSON.parse(raw); } catch { return; }
    if (d.type === 'UtteranceEnd') return handlers.onUtteranceEnd?.();
    if (d.type !== 'Results') return;
    const text = d.channel?.alternatives?.[0]?.transcript?.trim() || '';
    if (d.is_final) handlers.onFinal?.(text, !!d.speech_final);
    else if (text) handlers.onInterim?.(text);
  });
  ws.on('error', e => handlers.onError?.(e));
  ws.on('close', () => clearInterval(keepAlive));

  return {
    send(buf) { if (ws.readyState === 1) ws.send(buf); else if (ws.readyState === 0 && backlog.length < 500) backlog.push(buf); },
    close() {
      clearInterval(keepAlive);
      try { if (ws.readyState === 1) { ws.send(JSON.stringify({ type: 'CloseStream' })); ws.close(); } else ws.terminate(); } catch {}
    },
  };
}

/**
 * Synthesize one sentence. Yields raw audio chunks as they arrive so playback starts fast.
 * audio: { encoding: 'mulaw' | 'linear16', sample_rate: number }
 */
export async function* tts(text, audio, signal) {
  const params = new URLSearchParams({
    model: process.env.DEEPGRAM_VOICE || 'aura-2-thalia-en',
    encoding: audio.encoding,
    sample_rate: String(audio.sample_rate),
    container: 'none',
  });
  const res = await fetch(`https://api.deepgram.com/v1/speak?${params}`, {
    method: 'POST',
    headers: { Authorization: `Token ${KEY()}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ text }),
    signal,
  });
  if (!res.ok) throw new Error(`Deepgram TTS ${res.status}: ${await res.text()}`);
  for await (const chunk of res.body) yield Buffer.from(chunk);
}
