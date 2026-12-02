import 'dotenv/config';
import http from 'node:http';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { WebSocketServer } from 'ws';
import { CallSession, liveSessions } from './agent.js';
import { db, save, flush } from './db.js';
import { clinic, providerById } from './clinic.js';
import { clinicNow, addDays, spokenWhen } from './scheduler.js';
import { xml, validTwilioSignature, transferCall, twilioConfigured } from './twilio.js';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const PORT = +process.env.PORT || 3000;
const PUBLIC_URL = (process.env.PUBLIC_URL || '').replace(/\/$/, '');

const app = express();
app.disable('x-powered-by');
app.use(express.urlencoded({ extended: false }));
app.use(express.json());

// ---------- staff auth (dashboard, demo, APIs) ----------
function staffAuth(req, res, next) {
  const pw = process.env.DASHBOARD_PASSWORD;
  if (!pw) return next();
  const [, b64 = ''] = (req.headers.authorization || '').split(' ');
  const given = Buffer.from(b64, 'base64').toString().split(':').slice(1).join(':');
  const ok = given.length === pw.length && crypto.timingSafeEqual(Buffer.from(given), Buffer.from(pw));
  if (ok) return next();
  res.set('WWW-Authenticate', 'Basic realm="Clinic dashboard"').status(401).send('Login required');
}

// ---------- Twilio voice webhook ----------
app.post('/twilio/voice', (req, res) => {
  const base = PUBLIC_URL || `https://${req.headers.host}`;
  if (!validTwilioSignature(base + req.originalUrl, req.body, req.headers['x-twilio-signature'])) {
    return res.status(403).send('Bad signature');
  }
  const wsUrl = base.replace(/^http/, 'ws') + '/twilio/media';
  res.type('text/xml').send(`<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Connect>
    <Stream url="${xml(wsUrl)}">
      <Parameter name="from" value="${xml(req.body.From || '')}"/>
      <Parameter name="callSid" value="${xml(req.body.CallSid || '')}"/>
    </Stream>
  </Connect>
</Response>`);
});

// ---------- dashboard + demo ----------
app.get('/', (req, res) => res.redirect('/dashboard'));
app.get('/health', (req, res) => res.json({ ok: true, live_calls: liveSessions.size }));
app.get('/dashboard', staffAuth, (req, res) => res.sendFile(path.join(ROOT, 'public/dashboard.html')));
app.get('/demo', staffAuth, (req, res) => res.sendFile(path.join(ROOT, 'public/demo.html')));

const demoTokens = new Map(); // token -> expiry
app.post('/api/demo-token', staffAuth, (req, res) => {
  const token = crypto.randomBytes(16).toString('hex');
  demoTokens.set(token, Date.now() + 60_000);
  res.json({ token });
});

app.get('/api/overview', staffAuth, (req, res) => {
  const now = clinicNow();
  const days = Array.from({ length: 7 }, (_, i) => addDays(now.date, i - 6));
  const localDate = iso => new Intl.DateTimeFormat('en-CA', { timeZone: clinic.timezone }).format(new Date(iso));
  const week = db.calls.filter(c => localDate(c.started_at) >= days[0]);
  const prevStart = addDays(days[0], -7);
  const prev = db.calls.filter(c => { const d = localDate(c.started_at); return d >= prevStart && d < days[0]; });
  const stat = list => ({
    calls: list.length,
    resolved: list.filter(c => ['resolved', 'transferred', 'message_taken'].includes(c.outcome)).length,
    booked: list.reduce((n, c) => n + c.actions.filter(a => a.type === 'appointment_booked').length, 0),
    avg_sec: list.length ? Math.round(list.reduce((n, c) => n + c.duration_sec, 0) / list.length) : 0,
    emergencies: list.filter(c => c.emergency).length,
  });
  const intents = {};
  for (const c of week) intents[c.intent] = (intents[c.intent] || 0) + 1;

  res.json({
    clinic: { name: clinic.name, assistant: clinic.assistantName, timezone: clinic.timezone },
    today: now.date,
    stats: stat(week), prev: stat(prev),
    per_day: days.map(d => ({ date: d, calls: week.filter(c => localDate(c.started_at) === d).length })),
    intents: Object.entries(intents).sort((a, b) => b[1] - a[1]).map(([intent, n]) => ({ intent, n })),
    live: [...liveSessions.values()].map(s => s.liveView()),
    calls: db.calls.slice(-60).reverse().map(({ transcript, ...c }) => ({ ...c, lines: transcript.length })),
    appointments: db.appointments
      .filter(a => a.status === 'booked' && a.date >= now.date)
      .sort((a, b) => (a.date + a.time).localeCompare(b.date + b.time)).slice(0, 50)
      .map(a => ({ ...a, provider: providerById(a.provider_id)?.name, when: spokenWhen(a.date, a.time), visit: clinic.visitTypes[a.visit_type]?.label })),
    messages: db.messages.filter(m => m.status === 'open').reverse(),
    phone_ready: twilioConfigured(),
  });
});

app.get('/api/calls/:id', staffAuth, (req, res) => {
  const c = db.calls.find(x => x.id === req.params.id);
  c ? res.json(c) : res.status(404).json({ error: 'not found' });
});

app.post('/api/messages/:id/done', staffAuth, (req, res) => {
  const m = db.messages.find(x => x.id === req.params.id);
  if (!m) return res.status(404).json({ error: 'not found' });
  m.status = 'done'; m.done_at = new Date().toISOString(); save();
  res.json({ ok: true });
});

// ---------- media sockets ----------
const server = http.createServer(app);
const twilioWss = new WebSocketServer({ noServer: true });
const browserWss = new WebSocketServer({ noServer: true });

server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname === '/twilio/media') {
    twilioWss.handleUpgrade(req, socket, head, ws => twilioWss.emit('connection', ws, req));
  } else if (url.pathname === '/browser/media') {
    const token = url.searchParams.get('token');
    const exp = demoTokens.get(token);
    demoTokens.delete(token);
    if (!exp || exp < Date.now()) { socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n'); return socket.destroy(); }
    browserWss.handleUpgrade(req, socket, head, ws => browserWss.emit('connection', ws, req));
  } else socket.destroy();
});

// Phone calls: Twilio Media Streams, 8 kHz mu-law both ways.
twilioWss.on('connection', ws => {
  let session = null, streamSid = null, callSid = '';
  const send = obj => ws.readyState === 1 && ws.send(JSON.stringify(obj));
  const transport = {
    channel: 'phone',
    inFormat: { encoding: 'mulaw', sample_rate: 8000 },
    outFormat: { encoding: 'mulaw', sample_rate: 8000 },
    sendAudio(buf) { for (let i = 0; i < buf.length; i += 1600) send({ event: 'media', streamSid, media: { payload: buf.subarray(i, i + 1600).toString('base64') } }); },
    sendMark(name) { send({ event: 'mark', streamSid, mark: { name } }); },
    clear() { send({ event: 'clear', streamSid }); },
    hangup() { ws.close(); }, // no TwiML after <Connect>, so Twilio ends the call
    canTransfer: () => twilioConfigured() && !!process.env.STAFF_PHONE && !!callSid,
    transfer: () => transferCall(callSid, process.env.STAFF_PHONE),
  };
  ws.on('message', raw => {
    let m; try { m = JSON.parse(raw); } catch { return; }
    if (m.event === 'start') {
      streamSid = m.start.streamSid;
      callSid = m.start.callSid || m.start.customParameters?.callSid || '';
      session = new CallSession(transport, { callerPhone: m.start.customParameters?.from || '', callSid });
      console.log(`[call] ${session.id} from ${session.callerPhone || 'unknown'}`);
      session.start();
    } else if (m.event === 'media' && session) session.onAudio(Buffer.from(m.media.payload, 'base64'));
    else if (m.event === 'mark' && session) session.onMark(m.mark?.name);
    else if (m.event === 'stop') ws.close();
  });
  ws.on('close', () => session?.end());
  ws.on('error', e => console.error('[twilio ws]', e.message));
});

// Browser demo: 16 kHz PCM in, 24 kHz PCM out, JSON control messages.
browserWss.on('connection', ws => {
  let carry = null;
  const json = obj => ws.readyState === 1 && ws.send(JSON.stringify(obj));
  const transport = {
    channel: 'browser',
    inFormat: { encoding: 'linear16', sample_rate: 16000 },
    outFormat: { encoding: 'linear16', sample_rate: 24000 },
    sendAudio(buf) {
      if (carry) { buf = Buffer.concat([carry, buf]); carry = null; }
      if (buf.length % 2) { carry = buf.subarray(buf.length - 1); buf = buf.subarray(0, buf.length - 1); }
      if (buf.length && ws.readyState === 1) ws.send(buf);
    },
    sendMark(name) { json({ type: 'mark', name }); },
    clear() { carry = null; json({ type: 'clear' }); },
    hangup() { json({ type: 'end' }); setTimeout(() => ws.close(), 300); },
    canTransfer: () => false,
    transfer: () => {},
    event: obj => json(obj),
  };
  const session = new CallSession(transport, { callerPhone: 'browser demo' });
  console.log(`[demo] ${session.id}`);
  session.start();
  ws.on('message', (raw, isBinary) => {
    if (isBinary) return session.onAudio(raw);
    let m; try { m = JSON.parse(raw); } catch { return; }
    if (m.type === 'mark') session.onMark(m.name);
    if (m.type === 'hangup') ws.close();
  });
  ws.on('close', () => session.end());
});

// ---------- boot ----------
for (const k of ['ANTHROPIC_API_KEY', 'DEEPGRAM_API_KEY']) if (!process.env[k]) console.warn(`! ${k} is not set; calls will fail.`);
if (!process.env.DASHBOARD_PASSWORD) console.warn('! DASHBOARD_PASSWORD is not set; the dashboard is open to anyone who can reach this server.');
if (!twilioConfigured()) console.warn('i Twilio credentials not set: phone calls still work, but SMS confirmations and live transfers are off.');

server.listen(PORT, () => {
  console.log(`${clinic.name} voice agent on http://localhost:${PORT}`);
  console.log(`  Dashboard:   http://localhost:${PORT}/dashboard`);
  console.log(`  Talk to it:  http://localhost:${PORT}/demo`);
  console.log(`  Twilio voice webhook: ${PUBLIC_URL || 'https://<your-public-url>'}/twilio/voice`);
});
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { flush(); process.exit(0); });
