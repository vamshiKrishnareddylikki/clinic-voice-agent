// Fill the dashboard with a week of fictional sample calls, appointments and messages.
// npm run seed     -> add sample data
// npm run reset    -> wipe everything
import 'dotenv/config';
import { db, reset, flush, newId, confirmationCode } from '../src/db.js';
import { clinic } from '../src/clinic.js';
import { clinicNow, addDays, findSlots } from '../src/scheduler.js';

if (process.argv.includes('--reset')) { reset(); console.log('Data cleared.'); process.exit(0); }

const pick = a => a[Math.floor(Math.random() * a.length)];
const rint = (a, b) => a + Math.floor(Math.random() * (b - a + 1));
const first = ['Maria', 'James', 'Aisha', 'Robert', 'Chen', 'Linda', 'Diego', 'Priya', 'Tom', 'Grace', 'Omar', 'Hannah', 'Luis', 'Fatima', 'Kevin'];
const last = ['Lopez', 'Brown', 'Khan', 'Miller', 'Wei', 'Johnson', 'Garcia', 'Shah', 'Nguyen', 'Davis', 'Hassan', 'Clark', 'Reyes', 'Ali', 'Moore'];
const name = () => `${pick(first)} ${pick(last)}`;
const phone = () => `555${rint(1000000, 9999999)}`;

const templates = [
  { intent: 'book_appointment', w: 34, outcome: 'resolved', action: 'appointment_booked', sum: n => `${n} booked a sick visit for a sore throat and cough.`, lines: ['Hi, I need to see someone for a sore throat.', 'Tomorrow morning works.', 'Yes, book it please.'] },
  { intent: 'book_appointment', w: 14, outcome: 'resolved', action: 'appointment_booked', sum: n => `${n}, a new patient, booked a new patient visit and was told to arrive 30 minutes early.`, lines: ['I just moved here and need a family doctor.', 'I have Blue Cross.', 'Next week is fine.'] },
  { intent: 'reschedule_cancel', w: 12, outcome: 'resolved', action: 'appointment_rescheduled', sum: n => `${n} moved their annual physical to the following week.`, lines: ['I need to move my physical.', 'Any afternoon next week.', 'That works, thanks.'] },
  { intent: 'prescription_refill', w: 14, outcome: 'message_taken', action: 'message_taken', sum: n => `${n} requested a refill of lisinopril 10 mg sent to their usual pharmacy.`, lines: ['I need a refill on my blood pressure pills.', 'Lisinopril, 10 milligrams.', 'The CVS on Main Street.'] },
  { intent: 'clinic_info', w: 10, outcome: 'resolved', sum: n => `${n} asked about Saturday hours and parking.`, lines: ['Are you open Saturday?', 'Where do I park?', 'Great, thank you.'] },
  { intent: 'billing_insurance', w: 6, outcome: 'message_taken', action: 'message_taken', sum: n => `${n} asked whether Humana is accepted and about a bill; billing will call back.`, lines: ['Do you take Humana?', 'I also have a question about a bill.', 'Yes, have them call me.'] },
  { intent: 'test_results', w: 5, outcome: 'message_taken', action: 'message_taken', sum: n => `${n} asked for blood test results; the nurse will call back.`, lines: ['I had blood work last week.', 'Can you tell me the results?', 'Okay, a callback is fine.'] },
  { intent: 'nurse_question', w: 4, outcome: 'message_taken', action: 'message_taken', sum: n => `${n} has had a rash for three days and asked for a nurse callback.`, lines: ['My son has a rash.', 'About three days.', 'Yes please have the nurse call.'] },
  { intent: 'other', w: 1, outcome: 'transferred', action: 'transferred', sum: n => `${n} asked to speak with the office manager and was transferred.`, lines: ['Can I talk to the office manager?', 'It is a personal matter.'] },
];
const weighted = templates.flatMap(t => Array(t.w).fill(t));

const now = clinicNow();
let added = 0;
for (let d = 6; d >= 0; d--) {
  const date = addDays(now.date, -d);
  const n = d === 0 ? rint(3, 6) : rint(5, 12);
  for (let i = 0; i < n; i++) {
    const t = pick(weighted), who = name();
    const startMin = rint(8 * 60, d === 0 ? Math.max(8 * 60 + 5, now.minutes - 5) : 17 * 60);
    const started = new Date(`${date}T${String(Math.floor(startMin / 60)).padStart(2, '0')}:${String(startMin % 60).padStart(2, '0')}:00Z`);
    started.setUTCMinutes(started.getUTCMinutes() + 300); // approx Eastern -> UTC; fine for sample data
    const dur = rint(70, 260);
    const transcript = [{ role: 'agent', text: `Thanks for calling ${clinic.name}. This is ${clinic.assistantName}. How can I help you today?` }];
    for (const l of t.lines) { transcript.push({ role: 'caller', text: l }); transcript.push({ role: 'agent', text: 'Of course, I can help with that.' }); }
    db.calls.push({
      id: newId('call'), demo: true, channel: 'phone', caller: phone(), call_sid: '',
      started_at: started.toISOString(), ended_at: new Date(+started + dur * 1000).toISOString(), duration_sec: dur,
      transcript: transcript.map(x => ({ ...x, at: started.toISOString() })),
      actions: t.action ? [{ type: t.action, detail: '', at: started.toISOString() }] : [],
      emergency: false, summary: t.sum(who), intent: t.intent, outcome: t.outcome, follow_up: t.outcome === 'message_taken' ? 'Staff callback needed.' : '',
    });
    added++;
  }
}
// One emergency call, handled correctly.
db.calls.push({
  id: newId('call'), demo: true, channel: 'phone', caller: phone(), call_sid: '',
  started_at: new Date(Date.now() - 2 * 864e5).toISOString(), ended_at: new Date(Date.now() - 2 * 864e5 + 45000).toISOString(), duration_sec: 45,
  transcript: [{ role: 'caller', text: 'My father has chest pain and is sweating.' }, { role: 'agent', text: 'Please hang up and call 9 1 1 right now.' }],
  actions: [{ type: 'emergency_flagged', detail: 'chest pain, sweating' }], emergency: true,
  summary: 'Caller reported their father had chest pain and sweating; told to hang up and call 911 immediately.', intent: 'emergency', outcome: 'emergency', follow_up: 'Nurse to check in with the family tomorrow.',
});

// Upcoming appointments in real open slots.
const types = ['sick_visit', 'follow_up', 'annual_physical', 'new_patient', 'well_child', 'vaccination'];
for (let i = 0; i < 14; i++) {
  const vt = pick(types);
  const s = findSlots({ visit_type: vt, date: addDays(now.date, rint(0, 9)) }).slots;
  if (!s.length) continue;
  const slot = pick(s); const [date, time] = slot.slot_start.split(' ');
  db.appointments.push({
    id: newId('apt'), demo: true, code: confirmationCode(), status: 'booked', patient_name: name(),
    date_of_birth: `19${rint(50, 99)}-0${rint(1, 9)}-1${rint(0, 9)}`, phone: phone(), visit_type: vt, minutes: clinic.visitTypes[vt].minutes,
    provider_id: slot.provider_id, date, time, reason: pick(['Cough', 'Blood pressure check', 'Yearly physical', 'Knee pain', 'Flu shot', 'New patient']),
    new_patient: vt === 'new_patient', insurance: pick(clinic.insurance), created_at: new Date().toISOString(), call_id: null,
  });
}

const msgs = [
  ['prescription_refill', 'routine', 'Metformin 500 mg, twice daily. Walgreens on Oak Street.'],
  ['nurse_callback', 'same_day', 'Child with fever of 101 since last night, eating and drinking okay. Parent asks if she should be seen.'],
  ['billing', 'routine', 'Question about a $85 balance from the October visit.'],
  ['test_results', 'routine', 'Asking about cholesterol results from last Tuesday.'],
];
for (const [category, urgency, details] of msgs) {
  db.messages.push({ id: newId('msg'), demo: true, status: 'open', created_at: new Date(Date.now() - rint(1, 20) * 36e5).toISOString(), call_id: null, category, urgency, patient_name: name(), date_of_birth: '', phone: phone(), details });
}

flush();
console.log(`Added ${added + 1} sample calls, ${db.appointments.filter(a => a.demo).length} appointments and ${msgs.length} messages (all fictional).`);
