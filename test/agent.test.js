// Offline tests: scheduler, tools and the full call loop with fake speech + fake Claude.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'cva-'));
const { db, reset } = await import('../src/db.js');
const { findSlots, clinicNow, addDays, dow } = await import('../src/scheduler.js');
const { runTool } = await import('../src/tools.js');
const { CallSession, splitSentences } = await import('../src/agent.js');
const { systemPrompt } = await import('../src/prompt.js');

const wait = ms => new Promise(r => setTimeout(r, ms));
// A fixed Monday 9:00 AM so tests don't depend on the clock.
const MON = (() => { let d = clinicNow().date; while (dow(d) !== 1) d = addDays(d, 1); return d; })();
const now = { date: MON, minutes: 9 * 60 };

test('sentence splitter keeps abbreviations together', () => {
  const [s, rest] = splitSentences('I can book Dr. Patel at 9:20 AM. Does that work? And');
  assert.deepEqual(s, ['I can book Dr. Patel at 9:20 AM.', 'Does that work?']);
  assert.equal(rest.trim(), 'And');
});

test('availability skips past hours, lunch and booked slots', () => {
  reset();
  const r = findSlots({ visit_type: 'sick_visit', date: MON }, now);
  assert.ok(r.slots.length > 0);
  for (const s of r.slots) {
    const [d, t] = s.slot_start.split(' ');
    if (d === MON) assert.ok(t >= '10:00', 'no slot within the next hour');
    assert.ok(!(t >= '12:00' && t < '13:00'), 'no lunch slots');
  }
  const sunday = findSlots({ visit_type: 'sick_visit', date: addDays(MON, 6) }, now);
  assert.equal(sunday.requested_date_available, false);
});

test('book, find, reschedule and cancel', async () => {
  reset();
  const slot = findSlots({ visit_type: 'follow_up', date: addDays(MON, 1) }, now).slots[0];
  const base = { patient_name: 'Maria Lopez', date_of_birth: '1985-04-12', phone: '555-123-4567', visit_type: 'follow_up', new_patient: false };
  const b = await runTool('book_appointment', { ...base, provider_id: slot.provider_id, slot_start: slot.slot_start, reason: 'BP check' });
  assert.equal(b.ok, true);
  assert.match(b.confirmation_code, /^[A-Z0-9]{6}$/);
  const again = await runTool('book_appointment', { ...base, provider_id: slot.provider_id, slot_start: slot.slot_start });
  assert.equal(again.ok, false, 'double booking refused');

  const found = await runTool('find_appointments', { patient_name: 'maria  LOPEZ', date_of_birth: '1985-04-12' });
  assert.equal(found.found, 1);
  const wrongDob = await runTool('find_appointments', { patient_name: 'Maria Lopez', date_of_birth: '1985-04-13' });
  assert.equal(wrongDob.found, 0);

  const next = findSlots({ visit_type: 'follow_up', date: addDays(MON, 2) }).slots[0];
  const r = await runTool('reschedule_appointment', { confirmation_code: b.confirmation_code, date_of_birth: '1985-04-12', new_slot_start: next.slot_start, provider_id: next.provider_id });
  assert.equal(r.ok, true);
  const c = await runTool('cancel_appointment', { confirmation_code: b.confirmation_code.toLowerCase(), date_of_birth: '1985-04-12' });
  assert.equal(c.ok, true);
  assert.equal(db.appointments[0].status, 'cancelled');
});

test('system prompt includes safety rules and clinic facts', () => {
  const p = systemPrompt({ callerPhone: '+15551234567' });
  assert.match(p, /9 1 1/); assert.match(p, /9 8 8/); assert.match(p, /Dr\. Anita Patel/); assert.match(p, /Medicare/);
});

// ---------- full call with fakes ----------
function fakeLlm(script) {
  const calls = [];
  return {
    calls,
    messages: {
      stream(params, { signal }) {
        calls.push(structuredClone(params.messages));
        const step = script.shift() || { text: 'Okay.' };
        const handlers = [];
        return {
          on(ev, cb) { if (ev === 'text') handlers.push(cb); },
          async finalMessage() {
            const content = [];
            if (step.text) {
              for (const w of step.text.match(/\S+\s*/g)) { await wait(2); if (signal.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' }); handlers.forEach(h => h(w)); }
              content.push({ type: 'text', text: step.text });
            }
            if (step.tool) content.push({ type: 'tool_use', id: 'tu_' + calls.length, name: step.tool, input: typeof step.input === 'function' ? step.input() : step.input });
            return { content, stop_reason: step.tool ? 'tool_use' : 'end_turn' };
          },
        };
      },
      async create() {
        return { content: [{ type: 'text', text: '{"summary":"Booked a sick visit.","intent":"book_appointment","outcome":"resolved","follow_up":""}' }] };
      },
    },
  };
}

function fakeTransport({ autoAck = true } = {}) {
  const t = {
    channel: 'phone', inFormat: {}, outFormat: {}, audio: [], cleared: 0, hungUp: false, events: [],
    sendAudio(b) { t.audio.push(b.toString()); },
    sendMark(name) { if (autoAck) setTimeout(() => t.session.onMark(name), 5); },
    clear() { t.cleared++; },
    hangup() { t.hungUp = true; },
    canTransfer: () => false, transfer() {},
    event(e) { t.events.push(e); },
  };
  return t;
}

async function* fakeTts(text) { await wait(3); yield Buffer.from(text); }

test('full call: greeting, availability, booking, goodbye, hangup, summary', async () => {
  reset();
  let lastSlots;
  const llm = fakeLlm([
    { text: 'One moment while I check.', tool: 'check_availability', input: { visit_type: 'sick_visit', time_of_day: 'morning' } },
    { text: 'I have an opening. Would you like it?' },
    { text: 'Booking that now.', tool: 'book_appointment', input: () => {
      const s = findSlots({ visit_type: 'sick_visit', time_of_day: 'morning' }).slots[0]; lastSlots = s;
      return { patient_name: 'John Smith', date_of_birth: '1980-03-03', phone: '5551234567', visit_type: 'sick_visit', provider_id: s.provider_id, slot_start: s.slot_start, new_patient: false, reason: 'sore throat' };
    } },
    { text: 'You are all set. Goodbye!', tool: 'end_call', input: {} },
    { text: '' },
  ]);
  let stt;
  const t = fakeTransport();
  const s = new CallSession(t, { callerPhone: '+15551234567' }, { llm, tts: fakeTts, stt: (_f, h) => (stt = h, { send() {}, close() {} }) });
  t.session = s;
  s.start();
  await wait(50);
  assert.match(t.audio[0], /Thanks for calling/);

  stt.onFinal('I need a sick visit tomorrow morning.', true);
  await wait(400);
  assert.ok(t.audio.some(a => /One moment/.test(a)));
  assert.ok(t.audio.some(a => /I have an opening/.test(a)));

  stt.onFinal('Yes please. John Smith, March 3rd 1980.', true);
  await wait(500);
  assert.equal(db.appointments.length, 1);
  assert.equal(db.appointments[0].patient_name, 'John Smith');
  assert.ok(t.hungUp, 'hung up after goodbye played');

  // History is valid: alternating roles, tool results answered.
  const hist = s.messages;
  for (let i = 1; i < hist.length; i++) assert.notEqual(hist[i].role, hist[i - 1].role);

  await s.end();
  const rec = db.calls.at(-1);
  assert.equal(rec.intent, 'book_appointment');
  assert.equal(rec.outcome, 'resolved');
  assert.ok(rec.actions.some(a => a.type === 'appointment_booked'));
  assert.ok(lastSlots);
});

test('barge-in clears playback and the reply is redone with the new words', async () => {
  reset();
  const llm = fakeLlm([{ text: 'Sure, our hours are eight to five on weekdays and nine to noon on Saturday. Anything else?' }, { text: 'Our address is 1200 Maple Grove Avenue.' }]);
  let stt;
  const t = fakeTransport({ autoAck: false }); // caller hasn't heard the audio yet
  const s = new CallSession(t, {}, { llm, tts: fakeTts, stt: (_f, h) => (stt = h, { send() {}, close() {} }) });
  t.session = s;
  s.start();
  await wait(30);
  stt.onInterim('actually where are');
  assert.ok(t.cleared >= 1, 'greeting cleared on barge-in');

  stt.onFinal('What are your hours?', true);
  await wait(320);
  stt.onInterim('sorry I mean');          // interrupts mid-reply
  stt.onFinal('sorry I mean your address', true);
  await wait(450);
  const lastCall = llm.calls.at(-1);
  const lastUser = lastCall.at(-1);
  assert.equal(lastUser.role, 'user');
  assert.match(JSON.stringify(lastUser.content), /address/);
  await s.end();
});

test('emergency words are flagged', async () => {
  reset();
  const llm = fakeLlm([{ text: 'Please hang up and call 9 1 1 right now.', tool: 'flag_emergency', input: { description: 'chest pain' } }, { text: '' }]);
  let stt;
  const t = fakeTransport();
  const s = new CallSession(t, {}, { llm, tts: fakeTts, stt: (_f, h) => (stt = h, { send() {}, close() {} }) });
  t.session = s; s.start(); await wait(30);
  stt.onFinal('My dad has chest pain and is sweating', true);
  await wait(400);
  assert.equal(s.emergency, true);
  await s.end();
  assert.equal(db.calls.at(-1).outcome, 'emergency');
});
