// Appointment slots, computed in clinic-local time. Dates are 'YYYY-MM-DD', times 'HH:MM'.
import { clinic, providerById } from './clinic.js';
import { db } from './db.js';

export const toMin = t => { const [h, m] = t.split(':').map(Number); return h * 60 + m; };
export const toHHMM = m => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
export const dow = d => new Date(d + 'T12:00:00Z').getUTCDay();
export function addDays(d, n) { const x = new Date(d + 'T12:00:00Z'); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); }

export function clinicNow(now = new Date()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: clinic.timezone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(now).map(x => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, minutes: +p.hour * 60 + +p.minute };
}

export function spokenTime(hhmm) {
  const m = toMin(hhmm), h = Math.floor(m / 60), mm = m % 60;
  return `${((h + 11) % 12) + 1}${mm ? ':' + String(mm).padStart(2, '0') : ''} ${h < 12 ? 'AM' : 'PM'}`;
}
export function spokenDate(d) {
  return new Date(d + 'T12:00:00Z').toLocaleDateString('en-US', { timeZone: 'UTC', weekday: 'long', month: 'long', day: 'numeric' });
}
export const spokenWhen = (d, t) => `${spokenDate(d)} at ${spokenTime(t)}`;

export function isOpen(date) {
  return !!clinic.hours[dow(date)] && !clinic.holidays.includes(date);
}

const overlaps = (a1, a2, b1, b2) => a1 < b2 && b1 < a2;

/** Open start times (HH:MM) for one provider on one date for a visit of `minutes`. */
export function openTimes(providerId, date, minutes, now = clinicNow()) {
  const prov = providerById(providerId);
  if (!prov || !isOpen(date) || !prov.days.includes(dow(date))) return [];
  if (date < now.date) return [];
  const [open, close] = clinic.hours[dow(date)].map(toMin);
  const [l1, l2] = clinic.lunch.map(toMin);
  const booked = db.appointments
    .filter(a => a.status === 'booked' && a.provider_id === providerId && a.date === date)
    .map(a => [toMin(a.time), toMin(a.time) + a.minutes]);
  const earliest = date === now.date ? now.minutes + 60 : 0; // no same-hour bookings
  const out = [];
  for (let s = open; s + minutes <= close; s += clinic.slotStepMinutes) {
    const e = s + minutes;
    if (s < earliest) continue;
    if (overlaps(s, e, l1, l2)) continue;
    if (booked.some(([b1, b2]) => overlaps(s, e, b1, b2))) continue;
    out.push(toHHMM(s));
  }
  return out;
}

/**
 * Find bookable slots. Searches from `date` (or today) up to 21 days ahead and
 * returns a short, varied list so the agent can offer a few options by voice.
 */
export function findSlots({ visit_type, date, provider_id, time_of_day, limit = 6 }, now = clinicNow()) {
  const vt = clinic.visitTypes[visit_type];
  if (!vt) return { error: `Unknown visit_type. Use one of: ${Object.keys(clinic.visitTypes).join(', ')}` };
  const providers = provider_id ? [providerById(provider_id)].filter(Boolean) : clinic.providers;
  if (!providers.length) return { error: `Unknown provider_id. Use one of: ${clinic.providers.map(p => p.id).join(', ')}` };
  const start = date && date >= now.date ? date : now.date;
  const inWindow = t => !time_of_day || (time_of_day === 'morning' ? toMin(t) < 720 : toMin(t) >= 720);

  const slots = [];
  for (let i = 0; i < 21 && slots.length < limit; i++) {
    const d = addDays(start, i);
    const day = [];
    for (const p of providers) {
      for (const t of openTimes(p.id, d, vt.minutes, now)) if (inWindow(t)) day.push({ date: d, time: t, provider_id: p.id });
    }
    if (!day.length) continue;
    day.sort((a, b) => a.time.localeCompare(b.time));
    // Spread choices across the day and across providers, max 3 per day.
    const seen = new Set(), picked = [];
    const stride = Math.max(1, Math.floor(day.length / 3));
    for (let j = 0; j < day.length && picked.length < 3; j += stride) {
      if (!seen.has(day[j].time)) { seen.add(day[j].time); picked.push(day[j]); }
    }
    slots.push(...picked.slice(0, limit - slots.length));
  }
  return {
    visit: vt.label,
    minutes: vt.minutes,
    requested_date_available: date ? slots.some(s => s.date === date) : undefined,
    slots: slots.map(s => ({
      slot_start: `${s.date} ${s.time}`,
      provider_id: s.provider_id,
      provider: providerById(s.provider_id).name,
      spoken: spokenWhen(s.date, s.time),
    })),
  };
}

export function isSlotFree(provider_id, date, time, minutes, now = clinicNow(), ignoreId = null) {
  if (ignoreId) {
    const a = db.appointments.find(x => x.id === ignoreId);
    const prev = a?.status; if (a) a.status = 'tmp';
    try { return openTimes(provider_id, date, minutes, now).includes(time); }
    finally { if (a) a.status = prev; }
  }
  return openTimes(provider_id, date, minutes, now).includes(time);
}
