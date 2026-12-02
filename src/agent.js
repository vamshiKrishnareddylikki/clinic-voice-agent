// One phone (or browser) call: speech in -> Claude (with tools) -> speech out, with barge-in.
import Anthropic from '@anthropic-ai/sdk';
import { openStt, tts as deepgramTts } from './deepgram.js';
import { toolDefs, runTool } from './tools.js';
import { systemPrompt, greeting, summaryPrompt } from './prompt.js';
import { db, save, newId } from './db.js';

const MODEL = () => process.env.ANTHROPIC_MODEL || 'claude-haiku-5-5';
const EMERGENCY_RE = /\b(chest pain|chest pressure|can'?t breathe|cannot breathe|trouble breathing|not breathing|stroke|unconscious|passed out|severe bleeding|bleeding a lot|overdose|seizure|suicid|kill myself|end my life|anaphyla)/i;
const ABBREV = /^(dr|mr|mrs|ms|st|jr|sr|vs|no|a\.m|p\.m|e\.g|i\.e)\.$/i;

export const liveSessions = new Map();

/** Split streamed text into speakable sentences. Returns [sentences, remainder]. */
export function splitSentences(buf) {
  const out = []; let start = 0, m;
  const re = /[.!?]+["')\]]?(?=\s)/g;
  while ((m = re.exec(buf))) {
    const end = m.index + m[0].length;
    const piece = buf.slice(start, end).trim();
    const last = piece.split(/\s+/).pop();
    if (ABBREV.test(last) || /^\d+\.$/.test(last)) continue;
    if (piece) out.push(piece);
    start = end;
  }
  return [out, buf.slice(start)];
}

/** Minimal async queue so TTS for the next sentence downloads while this one plays. */
class Chan {
  q = []; done = false; err = null; wake = null;
  push(x) { this.q.push(x); this.wake?.(); }
  end(e) { this.done = true; this.err = e || null; this.wake?.(); }
  async *[Symbol.asyncIterator]() {
    for (;;) {
      if (this.q.length) { yield this.q.shift(); continue; }
      if (this.done) { if (this.err) throw this.err; return; }
      await new Promise(r => (this.wake = r)); this.wake = null;
    }
  }
}

export class CallSession {
  /**
   * transport: { channel, inFormat, outFormat, sendAudio(buf), sendMark(name), clear(), hangup(), canTransfer(), transfer(), event?(obj) }
   * deps (for tests): { llm, tts, stt }
   */
  constructor(transport, { callerPhone = '', callSid = '' } = {}, deps = {}) {
    this.id = newId('call');
    this.t = transport;
    this.callerPhone = callerPhone;
    this.callSid = callSid;
    this.llm = deps.llm || new Anthropic();
    this.tts = deps.tts || deepgramTts;
    this.sttFactory = deps.stt || openStt;

    this.messages = [];            // Claude conversation
    this.transcript = [];          // [{role:'agent'|'caller', text, at}]
    this.actions = [];             // [{type, detail, at}]
    this.emergency = false;
    this.startedAt = new Date();

    this.pending = '';             // finalized caller words not yet committed
    this.inbox = [];               // committed caller turns waiting for the next reply
    this.respondTimer = null;
    this.chain = Promise.resolve();// serializes responses
    this.current = null;           // AbortController of the active response
    this.generating = false;
    this.playChain = Promise.resolve();
    this.inflight = 0;             // sentences queued/playing on our side
    this.marks = new Set();        // sentences sent but not yet played on the caller's side
    this.markN = 0;
    this.hangupRequested = false;
    this.transferReason = null;
    this.ended = false;
  }

  // ---------- lifecycle ----------
  start() {
    liveSessions.set(this.id, this);
    this.stt = this.sttFactory(this.t.inFormat, {
      onInterim: text => this.onCallerSpeech(text),
      onFinal: (text, speechFinal) => {
        if (text) { this.onCallerSpeech(text); this.pending += ' ' + text; }
        if (speechFinal) this.commit();
      },
      onUtteranceEnd: () => this.commit(),
      onError: e => console.error(`[${this.id}] stt`, e.message),
    });
    const hello = greeting();
    this.record('agent', hello);
    this.speak(hello, (this.current = new AbortController()).signal);
  }

  onAudio(buf) { this.stt?.send(buf); }

  onMark(name) {
    this.marks.delete(name);
    this.maybeFinishPlayback();
  }

  async end() {
    if (this.ended) return;
    this.ended = true;
    clearTimeout(this.respondTimer);
    this.current?.abort();
    this.stt?.close();
    liveSessions.delete(this.id);
    const endedAt = new Date();
    const rec = {
      id: this.id, channel: this.t.channel, caller: this.callerPhone, call_sid: this.callSid,
      started_at: this.startedAt.toISOString(), ended_at: endedAt.toISOString(),
      duration_sec: Math.round((endedAt - this.startedAt) / 1000),
      transcript: this.transcript, actions: this.actions, emergency: this.emergency,
      summary: '', intent: 'other', outcome: this.fallbackOutcome(), follow_up: '',
    };
    db.calls.push(rec); save();
    if (this.transcript.some(l => l.role === 'caller')) {
      try { Object.assign(rec, await this.summarize()); }
      catch (e) { console.error(`[${this.id}] summary`, e.message); }
      if (this.emergency) { rec.intent = 'emergency'; rec.outcome = 'emergency'; }
      save();
    } else {
      rec.summary = 'Caller hung up without speaking.'; rec.outcome = 'unresolved'; save();
    }
  }

  // ---------- caller speech ----------
  busy() { return this.generating || this.inflight > 0 || this.marks.size > 0; }

  onCallerSpeech(text) {
    // Caller is talking: hold any queued reply, and stop the agent if it's mid-sentence (barge-in).
    clearTimeout(this.respondTimer);
    if (this.busy() && text.split(/\s+/).length >= 2 && !this.hangupRequested) this.interrupt();
  }

  commit() {
    const text = this.pending.replace(/\s+/g, ' ').trim();
    this.pending = '';
    if (!text || this.ended) return;
    this.record('caller', text);
    if (EMERGENCY_RE.test(text)) this.flagEmergency(text);
    this.inbox.push(text); // added to history when the next reply starts, so an interrupted reply is recorded first
    clearTimeout(this.respondTimer);
    // Short grace period: people pause mid-thought.
    this.respondTimer = setTimeout(() => {
      this.interrupt();
      this.chain = this.chain.then(() => this.respond()).catch(e => console.error(`[${this.id}] respond`, e));
    }, 300);
  }

  interrupt() {
    if (this.current && !this.current.signal.aborted) this.current.abort();
    if (this.inflight > 0 || this.marks.size > 0) this.t.clear();
    this.marks.clear();
  }

  addUserText(text) {
    const last = this.messages.at(-1);
    if (last?.role === 'user') {
      if (typeof last.content === 'string') last.content += ' ' + text;
      else last.content.push({ type: 'text', text });
    } else this.messages.push({ role: 'user', content: text });
  }

  // ---------- thinking + speaking ----------
  async respond() {
    for (const text of this.inbox.splice(0)) this.addUserText(text);
    if (this.ended || this.messages.at(-1)?.role !== 'user') return;
    const ac = (this.current = new AbortController());
    const { signal } = ac;
    this.generating = true;
    let spokenThisTurn = '';
    try {
      for (let step = 0; step < 6 && !signal.aborted; step++) {
        let buf = '';
        const stream = this.llm.messages.stream({
          model: MODEL(), max_tokens: 400, system: systemPrompt({ callerPhone: this.callerPhone }),
          tools: toolDefs, messages: this.messages,
        }, { signal });
        stream.on('text', delta => {
          if (signal.aborted) return;
          buf += delta; spokenThisTurn += delta;
          const [sentences, rest] = splitSentences(buf);
          buf = rest;
          for (const s of sentences) this.speak(s, signal);
        });
        const msg = await stream.finalMessage();
        if (signal.aborted) break;
        if (buf.trim()) this.speak(buf.trim(), signal);
        this.messages.push({ role: 'assistant', content: msg.content });
        const text = msg.content.filter(b => b.type === 'text').map(b => b.text).join(' ').trim();
        if (text) this.record('agent', text);
        spokenThisTurn = '';
        if (msg.stop_reason !== 'tool_use') break;

        const results = [];
        for (const b of msg.content.filter(b => b.type === 'tool_use')) {
          let out;
          try { out = await runTool(b.name, b.input, this); }
          catch (e) { out = { error: e.message }; }
          this.t.event?.({ type: 'tool', name: b.name });
          results.push({ type: 'tool_result', tool_use_id: b.id, content: JSON.stringify(out) });
        }
        this.messages.push({ role: 'user', content: results });
      }
    } catch (e) {
      if (!signal.aborted) {
        console.error(`[${this.id}] llm`, e.message);
        const sorry = "I'm sorry, I'm having trouble on my end. Please call back in a few minutes, or stay on the line and I'll try again.";
        this.speak(sorry, signal); this.record('agent', sorry);
        if (this.messages.at(-1)?.role === 'user') this.messages.push({ role: 'assistant', content: sorry });
      }
    } finally {
      // Keep history valid after an interruption: remember what was already said.
      if (signal.aborted && spokenThisTurn.trim() && this.messages.at(-1)?.role === 'user') {
        this.messages.push({ role: 'assistant', content: spokenThisTurn.trim() + ' —' });
        this.record('agent', spokenThisTurn.trim() + ' [interrupted]');
      }
      this.generating = false;
      this.maybeFinishPlayback();
    }
  }

  speak(text, signal) {
    const ch = new Chan();
    this.inflight++;
    (async () => {
      try { for await (const c of this.tts(text, this.t.outFormat, signal)) ch.push(c); ch.end(); }
      catch (e) { ch.end(e); }
    })();
    this.playChain = this.playChain.then(async () => {
      try {
        if (signal.aborted) return;
        for await (const c of ch) { if (signal.aborted) return; this.t.sendAudio(c); }
        if (signal.aborted) return;
        const name = `m${++this.markN}`;
        this.marks.add(name);
        this.t.sendMark(name);
      } catch (e) {
        if (!signal.aborted) console.error(`[${this.id}] tts`, e.message);
      } finally {
        this.inflight--;
        this.maybeFinishPlayback();
      }
    });
  }

  maybeFinishPlayback() {
    if (this.generating || this.inflight > 0 || this.marks.size > 0 || this.ended) return;
    if (this.transferReason) {
      const reason = this.transferReason; this.transferReason = null;
      this.logAction('transferred', reason);
      Promise.resolve(this.t.transfer()).catch(e => console.error(`[${this.id}] transfer`, e.message));
    } else if (this.hangupRequested) {
      this.t.hangup();
    }
  }

  // ---------- used by tools ----------
  logAction(type, detail = '') {
    this.actions.push({ type, detail, at: new Date().toISOString() });
    this.t.event?.({ type: 'action', action: type, detail });
  }
  flagEmergency(description) {
    if (!this.emergency) this.logAction('emergency_flagged', description);
    this.emergency = true;
  }
  requestTransfer(reason) {
    if (!this.t.canTransfer()) return { ok: false, note: 'Live transfer is not available on this line. Offer to take a message for a staff callback instead.' };
    this.transferReason = reason;
    return { ok: true, note: 'The transfer starts as soon as you finish speaking. Do not say anything else.' };
  }
  requestHangup() {
    this.hangupRequested = true;
    setTimeout(() => !this.ended && this.t.hangup(), 20000); // safety net
    return { ok: true, note: 'Call will end after your last sentence plays. Say nothing more.' };
  }

  // ---------- records ----------
  record(role, text) {
    const line = { role, text, at: new Date().toISOString() };
    this.transcript.push(line);
    this.t.event?.({ type: 'transcript', role, text });
  }
  fallbackOutcome() {
    const a = new Set(this.actions.map(x => x.type));
    if (this.emergency) return 'emergency';
    if (a.has('transferred')) return 'transferred';
    if ([...a].some(x => x.startsWith('appointment_'))) return 'resolved';
    if (a.has('message_taken')) return 'message_taken';
    return 'unresolved';
  }
  async summarize() {
    const text = this.transcript.map(l => `${l.role === 'agent' ? 'Assistant' : 'Caller'}: ${l.text}`).join('\n')
      + (this.actions.length ? `\n\nActions taken: ${this.actions.map(a => `${a.type} ${a.detail}`).join('; ')}` : '');
    const res = await this.llm.messages.create({ model: MODEL(), max_tokens: 300, messages: [{ role: 'user', content: summaryPrompt(text) }] });
    const raw = res.content.filter(b => b.type === 'text').map(b => b.text).join('');
    const j = JSON.parse(raw.slice(raw.indexOf('{'), raw.lastIndexOf('}') + 1));
    return { summary: String(j.summary || ''), intent: String(j.intent || 'other'), outcome: String(j.outcome || this.fallbackOutcome()), follow_up: String(j.follow_up || '') };
  }

  liveView() {
    return { id: this.id, channel: this.t.channel, caller: this.callerPhone, started_at: this.startedAt.toISOString(), emergency: this.emergency, transcript: this.transcript.slice(-8) };
  }
}
