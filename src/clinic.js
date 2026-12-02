// Everything the agent knows about the clinic. Edit this file to fit a real practice.
// All names, numbers and policies below are sample data for a fictional clinic.

export const clinic = {
  name: 'Metro Health Family Medicine',
  assistantName: 'Maya',
  timezone: process.env.CLINIC_TZ || 'America/New_York',
  phone: '(555) 010-2400',
  fax: '(555) 010-2401',
  address: '1200 Maple Grove Avenue, Suite 200, Springfield',
  parking: 'Free parking in the lot behind the building; the entrance is on the north side.',

  // Day of week (0 = Sunday) -> [open, close] in 24h clinic time. null = closed.
  hours: {
    0: null,
    1: ['08:00', '17:00'],
    2: ['08:00', '17:00'],
    3: ['08:00', '17:00'],
    4: ['08:00', '19:00'],
    5: ['08:00', '16:00'],
    6: ['09:00', '12:00'],
  },
  lunch: ['12:00', '13:00'],
  slotStepMinutes: 20,
  holidays: ['2026-12-24', '2026-12-25', '2027-01-01'],

  providers: [
    { id: 'dr-patel', name: 'Dr. Anita Patel', title: 'MD', days: [1, 2, 3, 4, 5], note: 'Adults and children; special interest in diabetes care.' },
    { id: 'dr-okafor', name: 'Dr. James Okafor', title: 'DO', days: [1, 3, 4, 5, 6], note: 'Adults and children; sports medicine.' },
    { id: 'np-rivera', name: 'Lena Rivera', title: 'NP', days: [2, 3, 4, 5, 6], note: 'Sick visits, well-child checks, women\'s health.' },
  ],

  visitTypes: {
    sick_visit: { label: 'Sick visit', minutes: 20 },
    follow_up: { label: 'Follow-up visit', minutes: 20 },
    annual_physical: { label: 'Annual physical', minutes: 40 },
    well_child: { label: 'Well-child check', minutes: 40 },
    new_patient: { label: 'New patient visit', minutes: 60 },
    vaccination: { label: 'Vaccination / flu shot', minutes: 20 },
    telehealth: { label: 'Telehealth video visit', minutes: 20 },
  },

  insurance: ['Aetna', 'Blue Cross Blue Shield', 'Cigna', 'UnitedHealthcare', 'Humana', 'Medicare', 'Medicaid'],

  policies: [
    'Please arrive 15 minutes early and bring a photo ID, insurance card, and a list of current medications.',
    'New patients should arrive 30 minutes early to complete paperwork.',
    'Cancel or reschedule at least 24 hours ahead to avoid a $50 late-cancellation fee.',
    'Prescription refill requests take up to 2 business days. Controlled substances need a visit.',
    'Lab and imaging results are released by the provider through the patient portal or a call from the nurse. The assistant cannot read results over the phone.',
    'Same-day sick visits are held each weekday morning; call early.',
    'After hours, an on-call provider can be reached through the answering service for urgent issues that cannot wait.',
    'Self-pay office visits start at $120; the billing office can give exact estimates.',
    'Patient portal: patients can message the care team, see results and pay bills online.',
  ],
};

export const providerById = id => clinic.providers.find(p => p.id === id);
export const providerLabel = p => `${p.name}${p.title === 'NP' ? ', nurse practitioner' : ''}`;
