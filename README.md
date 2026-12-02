# Clinic Voice Agent

An AI phone receptionist for a family medicine clinic, built from scratch.
It answers calls, books, moves and cancels appointments, takes refill and callback
messages, sends emergencies to 911, and logs everything to a live dashboard.

The clinic is fictional: **Maple Grove Family Medicine**, with "Maya" as the assistant.
Edit `src/clinic.js` to change providers, hours, visit types, insurance and policies.

```
Caller ──phone──> Twilio ──audio (WebSocket)──> server.js
                                                  │
                         Deepgram speech-to-text <┤  (live transcript, end-of-turn detection)
                         Claude + clinic tools    <┤  (check slots, book, cancel, message, transfer)
                         Deepgram text-to-speech  <┘  (streamed back sentence by sentence)
                                                  │
                                   db.json ──> Dashboard (/dashboard)
```

## What it does

| Feature | Where |
| --- | --- |
| Natural conversation, interruptions (barge-in), short spoken replies | `src/agent.js` |
| Appointment search, booking, reschedule, cancel (no double-booking, lunch, holidays) | `src/scheduler.js`, `src/tools.js` |
| Identity check (full name + date of birth) before touching appointments | `src/prompt.js`, `src/tools.js` |
| Refills, nurse callbacks, billing, records → staff message queue | `take_message` tool |
| Emergency handling: 911 / 988 guidance, call flagged on the dashboard | prompt + keyword check |
| No medical advice, no reading results | `src/prompt.js` |
| Text confirmations, live transfer to front desk (optional, Twilio) | `src/twilio.js` |
| Call summaries, intent and outcome after every call | `CallSession.summarize()` |
| Dashboard: live calls with transcript, KPIs, calls/day, top intents, calls, appointments, messages | `public/dashboard.html` |
| Talk to the agent in your browser, no phone number needed | `public/demo.html` |

## 1. Run it on your computer (about 5 minutes)

You need Node.js 20 or newer, plus API keys from:
- **Anthropic** (console.anthropic.com) for Claude
- **Deepgram** (console.deepgram.com) for speech-to-text and the voice; new accounts get free credit

```bash
npm install
cp .env.example .env        # then paste your keys into .env
npm run seed                # optional: a week of fictional sample calls for the dashboard
npm start
```

Open http://localhost:3000/demo, log in with any username and your `DASHBOARD_PASSWORD`,
press **Start call** and talk. Use headphones. Watch http://localhost:3000/dashboard update live.

`npm run reset` wipes all data. `npm test` runs the offline tests (no keys needed).

## 2. Connect a real phone number

1. Create a Twilio account and buy a phone number with voice.
2. Make your server reachable over https:
   - **Testing:** `ngrok http 3000`, then set `PUBLIC_URL` in `.env` to the https URL ngrok prints and restart.
   - **Always on:** deploy (see below).
3. In Twilio Console → Phone Numbers → your number → **Voice configuration**:
   "A call comes in" → **Webhook** → `https://YOUR_PUBLIC_URL/twilio/voice` (HTTP POST).
4. Call the number.

Optional extras, by adding to `.env`:
- `TWILIO_ACCOUNT_SID` + `TWILIO_AUTH_TOKEN`: verifies requests really come from Twilio, and turns on the next two.
- `TWILIO_PHONE_NUMBER`: texts appointment confirmations (no medical details in the text).
- `STAFF_PHONE`: lets the agent transfer callers to the front desk.

## 3. Deploy (Render example)

1. Push this folder to a GitHub repo (`.env` and `data/` are git-ignored).
2. On render.com: **New → Blueprint**, pick the repo. `render.yaml` sets up a web service with a small disk for `data/`.
3. Fill in the environment variables it asks for; set `PUBLIC_URL` to the Render URL.
4. Point your Twilio number at `https://YOUR-APP.onrender.com/twilio/voice`.

Railway, Fly.io or any VPS work too: it's one Node process that needs WebSockets and a persistent `data/` folder.

## Tuning

- **Speed:** `ANTHROPIC_MODEL=claude-haiku-5-5` is the default because it's fastest. A larger model is smarter but adds delay on the phone.
- **Voice:** `DEEPGRAM_VOICE`, e.g. `aura-2-thalia-en`, `aura-2-andromeda-en`, `aura-2-apollo-en`.
- **Medical vocabulary:** `DEEPGRAM_STT_MODEL=nova-3-medical` if your Deepgram plan includes it.
- **Turn-taking:** `endpointing` and `utterance_end_ms` in `src/deepgram.js`, and the 300 ms grace period in `CallSession.commit()`.

## Before using it with real patients

This is a working prototype and portfolio project, not a certified medical product.
- Call recordings and transcripts are protected health information. In the US, HIPAA requires a signed Business Associate Agreement (BAA) with every vendor that touches them (Twilio, Deepgram, Anthropic, your host), and encrypted, access-controlled storage. Replace `db.json` with a real database and use proper staff logins.
- Have the clinic review the prompt, the emergency wording and every policy in `src/clinic.js`.
- Tell callers they are talking to an AI (the greeting does) and check your state's call-recording consent rules.
- Connect a real scheduling system (EHR/practice-management API) instead of the built-in calendar.

## Project layout

```
src/server.js     HTTP routes, Twilio webhook, phone + browser audio sockets
src/agent.js      One call: speech in → Claude with tools → speech out, barge-in, summary
src/prompt.js     The receptionist's instructions and safety rules
src/tools.js      Tools Claude can call (availability, booking, messages, transfer, hang up)
src/scheduler.js  Slot math in clinic-local time
src/clinic.js     Clinic facts (edit me)
src/deepgram.js   Speech-to-text and text-to-speech
src/twilio.js     SMS, call transfer, webhook signature check
src/db.js         JSON file storage
public/           Dashboard and browser demo
scripts/seed.js   Sample data
test/             Offline tests with fake speech and a fake Claude
```
