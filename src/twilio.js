// Minimal Twilio REST helpers (no SDK): SMS, live call transfer, webhook signature check.
import crypto from 'node:crypto';

const SID = () => process.env.TWILIO_ACCOUNT_SID;
const TOKEN = () => process.env.TWILIO_AUTH_TOKEN;
export const twilioConfigured = () => !!(SID() && TOKEN());

async function twilioPost(path, params) {
  const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${SID()}${path}`, {
    method: 'POST',
    headers: {
      Authorization: 'Basic ' + Buffer.from(`${SID()}:${TOKEN()}`).toString('base64'),
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams(params),
  });
  if (!res.ok) throw new Error(`Twilio ${res.status}: ${await res.text()}`);
  return res.json();
}

export const xml = s => String(s).replace(/[<>&"']/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' }[c]));

/** Text a confirmation. Keeps PHI out of the message body (no reason for visit). */
export async function sendSms(to, body) {
  const from = process.env.TWILIO_PHONE_NUMBER;
  if (!twilioConfigured() || !from || !to) return { sent: false };
  const num = to.startsWith('+') ? to : to.length === 10 ? '+1' + to : '+' + to;
  try { await twilioPost('/Messages.json', { From: from, To: num, Body: body }); return { sent: true }; }
  catch (e) { console.error('[sms]', e.message); return { sent: false }; }
}

/** Redirect a live call to a staff number. */
export async function transferCall(callSid, number) {
  await twilioPost(`/Calls/${callSid}.json`, { Twiml: `<Response><Dial>${xml(number)}</Dial></Response>` });
}

/** Validate X-Twilio-Signature (https://www.twilio.com/docs/usage/security). */
export function validTwilioSignature(url, params, signature) {
  if (!TOKEN()) return true;
  const data = url + Object.keys(params).sort().map(k => k + params[k]).join('');
  const expected = crypto.createHmac('sha1', TOKEN()).update(data).digest('base64');
  const a = Buffer.from(expected), b = Buffer.from(signature || '');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
