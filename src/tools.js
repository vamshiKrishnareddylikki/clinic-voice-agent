// Tools the agent can call. Each handler returns a plain object; it is sent back to Claude as JSON.
import { clinic, providerById } from './clinic.js';
import { db, save, newId, confirmationCode } from './db.js';
import { findSlots, isSlotFree, spokenWhen, clinicNow, toMin } from './scheduler.js';
import { sendSms } from './twilio.js';

const visitTypeEnum = Object.keys(clinic.visitTypes);
const providerEnum = clinic.providers.map(p => p.id);

export const toolDefs = [
  {
    name: 'check_availability',
    description: 'Find open appointment slots. Call before offering any time. Returns up to 6 options; offer the caller two or three.',
    input_schema: {
      type: 'object',
      properties: {
        visit_type: { type: 'string', enum: visitTypeEnum },
        date: { type: 'string', description: 'Preferred first date, YYYY-MM-DD. Omit for the soonest.' },
        provider_id: { type: 'string', enum: providerEnum, description: 'Only if the caller asked for a specific provider.' },
        time_of_day: { type: 'string', enum: ['morning', 'afternoon'] },
      },
      required: ['visit_type'],
    },
  },
  {
    name: 'book_appointment',
    description: 'Book a slot returned by check_availability, after the caller confirmed every detail out loud.',
    input_schema: {
      type: 'object',
      properties: {
        patient_name: { type: 'string', description: 'Full name' },
        date_of_birth: { type: 'string', description: 'YYYY-MM-DD' },
        phone: { type: 'string', description: 'Callback number, digits only' },
        visit_type: { type: 'string', enum: visitTypeEnum },
        provider_id: { type: 'string', enum: providerEnum },
        slot_start: { type: 'string', description: 'YYYY-MM-DD HH:MM exactly as returned by check_availability' },
        reason: { type: 'string', description: 'Brief reason for visit in the caller\'s words' },
        new_patient: { type: 'boolean' },
        insurance: { type: 'string', description: 'Insurance plan name, or "self-pay"' },
      },
      required: ['patient_name', 'date_of_birth', 'phone', 'visit_type', 'provider_id', 'slot_start', 'new_patient'],
    },
  },
  {
    name: 'find_appointments',
    description: 'Look up a patient\'s upcoming appointments. Requires full name and date of birth.',
    input_schema: {
      type: 'object',
      properties: { patient_name: { type: 'string' }, date_of_birth: { type: 'string', description: 'YYYY-MM-DD' } },
      required: ['patient_name', 'date_of_birth'],
    },
  },
  {
    name: 'cancel_appointment',
    description: 'Cancel an appointment after the caller confirms which one.',
    input_schema: {
      type: 'object',
      properties: { confirmation_code: { type: 'string' }, date_of_birth: { type: 'string', description: 'YYYY-MM-DD, must match' } },
      required: ['confirmation_code', 'date_of_birth'],
    },
  },
  {
    name: 'reschedule_appointment',
    description: 'Move an appointment to a new slot from check_availability, after the caller confirms.',
    input_schema: {
      type: 'object',
      properties: {
        confirmation_code: { type: 'string' },
        date_of_birth: { type: 'string', description: 'YYYY-MM-DD, must match' },
        new_slot_start: { type: 'string', description: 'YYYY-MM-DD HH:MM' },
        provider_id: { type: 'string', enum: providerEnum },
      },
      required: ['confirmation_code', 'date_of_birth', 'new_slot_start', 'provider_id'],
    },
  },
  {
    name: 'take_message',
    description: 'Leave a message for clinic staff: refill requests, nurse callbacks for symptoms or medical questions, billing, records, test results, or anything you cannot handle.',
    input_schema: {
      type: 'object',
      properties: {
        category: { type: 'string', enum: ['prescription_refill', 'nurse_callback', 'test_results', 'billing', 'records', 'referral', 'other'] },
        patient_name: { type: 'string' },
        date_of_birth: { type: 'string', description: 'YYYY-MM-DD' },
        phone: { type: 'string' },
        details: { type: 'string', description: 'What staff need to know: medication and pharmacy for refills, symptoms and how long for nurse callbacks, etc.' },
        urgency: { type: 'string', enum: ['routine', 'same_day'] },
      },
      required: ['category', 'patient_name', 'phone', 'details', 'urgency'],
    },
  },
  {
    name: 'transfer_to_staff',
    description: 'Transfer the call to front-desk staff when the caller insists on a person or the request needs one now. Tell the caller you are transferring first.',
    input_schema: { type: 'object', properties: { reason: { type: 'string' } }, required: ['reason'] },
  },
  {
    name: 'flag_emergency',
    description: 'Record that the caller described a possible emergency. Call this right after telling them to hang up and dial 911 (or 988 for a mental-health crisis).',
    input_schema: { type: 'object', properties: { description: { type: 'string' } }, required: ['description'] },
  },
  {
    name: 'end_call',
    description: 'Hang up. Use only after you have said goodbye and the caller has nothing else.',
    input_schema: { type: 'object', properties: {} },
  },
];

const norm = s => String(s || '').toLowerCase().replace(/[^a-z]/g, '');
const digits = s => String(s || '').replace(/\D/g, '');
const sameName = (a, b) => {
  const x = norm(a), y = norm(b);
  if (x === y) return true;
  // tolerate a middle name / initial: first and last word match
  const wa = String(a).toLowerCase().split(/\s+/), wb = String(b).toLowerCase().split(/\s+/);
  return norm(wa[0]) === norm(wb[0]) && norm(wa.at(-1)) === norm(wb.at(-1));
};
const validDate = d => /^\d{4}-\d{2}-\d{2}$/.test(d || '');
const parseSlot = s => { const m = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2})$/.exec(String(s || '').trim()); return m ? { date: m[1], time: m[2] } : null; };

function apptView(a) {
  return { confirmation_code: a.code, when: spokenWhen(a.date, a.time), provider: providerById(a.provider_id)?.name, visit: clinic.visitTypes[a.visit_type]?.label };
}

export async function runTool(name, input, session) {
  const now = clinicNow();
  switch (name) {
    case 'check_availability':
      return findSlots(input, now);

    case 'book_appointment': {
      const slot = parseSlot(input.slot_start);
      const vt = clinic.visitTypes[input.visit_type];
      if (!slot || !vt) return { ok: false, error: 'Invalid slot_start or visit_type.' };
      if (!validDate(input.date_of_birth)) return { ok: false, error: 'date_of_birth must be YYYY-MM-DD.' };
      if (digits(input.phone).length < 10) return { ok: false, error: 'Need a 10-digit phone number.' };
      const minutes = input.new_patient && input.visit_type !== 'new_patient' ? Math.max(vt.minutes, 40) : vt.minutes;
      if (!isSlotFree(input.provider_id, slot.date, slot.time, minutes, now)) {
        return { ok: false, error: 'That slot is no longer available.', alternatives: findSlots({ visit_type: input.visit_type, date: slot.date, limit: 3 }, now).slots };
      }
      const appt = {
        id: newId('apt'), code: confirmationCode(), status: 'booked',
        patient_name: input.patient_name.trim(), date_of_birth: input.date_of_birth, phone: digits(input.phone),
        visit_type: input.visit_type, minutes, provider_id: input.provider_id, date: slot.date, time: slot.time,
        reason: input.reason || '', new_patient: !!input.new_patient, insurance: input.insurance || '',
        created_at: new Date().toISOString(), call_id: session?.id || null,
      };
      db.appointments.push(appt); save();
      session?.logAction('appointment_booked', appt.code);
      const sms = await sendSms(appt.phone, `${clinic.name}: your appointment is confirmed for ${spokenWhen(appt.date, appt.time)}. Confirmation code ${appt.code}. To change it call ${clinic.phone}.`);
      return { ok: true, ...apptView(appt), text_confirmation_sent: sms.sent, arrive: appt.new_patient ? '30 minutes early' : '15 minutes early' };
    }

    case 'find_appointments': {
      if (!validDate(input.date_of_birth)) return { error: 'date_of_birth must be YYYY-MM-DD.' };
      const list = db.appointments.filter(a => a.status === 'booked' && a.date >= now.date && a.date_of_birth === input.date_of_birth && sameName(a.patient_name, input.patient_name));
      return { found: list.length, appointments: list.sort((a, b) => (a.date + a.time).localeCompare(b.date + b.time)).map(apptView) };
    }

    case 'cancel_appointment': {
      const a = db.appointments.find(x => x.code === String(input.confirmation_code).toUpperCase().replace(/\s/g, '') && x.status === 'booked');
      if (!a || a.date_of_birth !== input.date_of_birth) return { ok: false, error: 'No matching appointment for that code and date of birth.' };
      a.status = 'cancelled'; a.cancelled_at = new Date().toISOString(); save();
      session?.logAction('appointment_cancelled', a.code);
      const days = (Date.parse(a.date + 'T00:00:00Z') - Date.parse(now.date + 'T00:00:00Z')) / 864e5;
      const hoursAway = (days * 1440 + toMin(a.time) - now.minutes) / 60;
      return { ok: true, cancelled: apptView(a), late_cancellation: hoursAway < 24 };
    }

    case 'reschedule_appointment': {
      const a = db.appointments.find(x => x.code === String(input.confirmation_code).toUpperCase().replace(/\s/g, '') && x.status === 'booked');
      if (!a || a.date_of_birth !== input.date_of_birth) return { ok: false, error: 'No matching appointment for that code and date of birth.' };
      const slot = parseSlot(input.new_slot_start);
      if (!slot) return { ok: false, error: 'new_slot_start must be YYYY-MM-DD HH:MM.' };
      if (!isSlotFree(input.provider_id, slot.date, slot.time, a.minutes, now, a.id)) return { ok: false, error: 'That slot is not available.' };
      Object.assign(a, { date: slot.date, time: slot.time, provider_id: input.provider_id, rescheduled_at: new Date().toISOString() }); save();
      session?.logAction('appointment_rescheduled', a.code);
      await sendSms(a.phone, `${clinic.name}: your appointment has moved to ${spokenWhen(a.date, a.time)}. Code ${a.code}.`);
      return { ok: true, ...apptView(a) };
    }

    case 'take_message': {
      const m = {
        id: newId('msg'), status: 'open', created_at: new Date().toISOString(), call_id: session?.id || null,
        category: input.category, urgency: input.urgency, patient_name: input.patient_name,
        date_of_birth: input.date_of_birth || '', phone: digits(input.phone), details: input.details,
      };
      db.messages.push(m); save();
      session?.logAction('message_taken', input.category);
      const when = input.category === 'prescription_refill' ? 'within 2 business days' : input.urgency === 'same_day' ? 'today' : 'within 1 business day';
      return { ok: true, staff_will_respond: when };
    }

    case 'transfer_to_staff':
      return session ? session.requestTransfer(input.reason) : { ok: false };

    case 'flag_emergency':
      session?.flagEmergency(input.description);
      return { ok: true, note: 'Flagged. Keep urging them to call 911 now; do not continue other business.' };

    case 'end_call':
      return session ? session.requestHangup() : { ok: true };

    default:
      return { error: `Unknown tool ${name}` };
  }
}
