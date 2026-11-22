# Awaaz — Architecture

Awaaz lets a business owner who may not read or write run their business by sending **WhatsApp voice notes** in Urdu, Punjabi, Pashto, Sindhi, Saraiki or English. There is no app and no screen: WhatsApp is the only frontend. Awaaz keeps the books, the customer credit ledger (*khata*), staff tasks and reports, and answers with a short **voice note plus text**.

## 1. Request flow

```
 Owner / staff phone
   │  voice note (OGG/Opus) or text
   ▼
 WhatsApp Cloud API (Meta) ──POST /webhook──►  Fastify API
                                               │ 1. verify X-Hub-Signature-256
                                               │ 2. save inbound message (unique wa_message_id → idempotent)
                                               │ 3. enqueue job, return 200 in < 1 s
                                               ▼
                                         Job queue (BullMQ on Redis; in-process in dev)
                                               ▼
                                         Worker: handleMessage()
   ┌───────────────────────────────────────────┼─────────────────────────────────────┐
   │ a. resolve business + member              │                                     │
   │ b. download audio from Graph API          │                                     │
   │ c. Speech-to-text ──────────────────────► OpenAI transcription (multilingual)    │
   │ d. Understand ──────────────────────────► Claude: transcript → JSON actions     │
   │ e. Execute actions in one DB transaction ► PostgreSQL (ledger, khata, tasks)    │
   │ f. Compose reply ───────────────────────► Claude: results → short reply         │
   │ g. Text-to-speech ──────────────────────► OpenAI TTS (OGG/Opus voice note)      │
   │ h. Send reply + notify staff ───────────► WhatsApp Cloud API                    │
   └──────────────────────────────────────────────────────────────────────────────────┘
```

Every external service sits behind an interface (`Messenger`, `SpeechToText`, `TextToSpeech`, `IntentExtractor`, `ReplyComposer`) with a real and a fake implementation. Tests and the simulator run the whole pipeline with fakes and an embedded PostgreSQL (PGlite), with no keys and no network.

## 2. Components

| Component | File(s) | Responsibility |
|---|---|---|
| Webhook API | `src/app.ts` | Meta verification handshake, signature check, idempotent intake, enqueue |
| Queue | `src/queue/` | Decouples the 5–15 s AI pipeline from Meta's webhook timeout; retries with backoff |
| Pipeline | `src/pipeline/handle-message.ts` | Orchestrates steps a–h, logs every step, never throws back to the queue without recording the error |
| Speech | `src/speech/` | STT and TTS providers |
| Understanding | `src/nlu/` | Prompt, action schema (Zod → JSON Schema structured output), Claude extractor and reply composer |
| Executor | `src/pipeline/executor.ts` | Turns actions into domain calls, enforces roles, records undo log |
| Domain | `src/domain/` | Ledger, khata balances, tasks, members, reports, undo |
| WhatsApp client | `src/whatsapp/` | Payload parsing, media download, send text/voice/template, 24-hour window rule |
| Database | `src/db/schema.ts` | Drizzle ORM schema and migrations |

## 3. What a voice note can do

| Intent | Example (Roman Urdu) | Result |
|---|---|---|
| Record sale / purchase / expense / income | "Aaj 12 hazar ki sale hui" | Ledger entry |
| Credit (*udhaar*) given or taken | "Aslam ko 2500 ka saman udhaar diya" | Khata entry, balance updated |
| Payment received / made | "Aslam ne 1000 wapas kar diye" | Khata balance reduced |
| Assign task | "Bilal ko bolo kal subah godown saaf kare" | Task created, Bilal notified on WhatsApp |
| Complete task | (staff) "Godown saaf ho gaya" | Task closed, owner informed |
| Reports | "Aaj ka hisaab batao", "Aslam ka kitna baqaya hai", "Kis kis se paise lene hain" | Spoken summary |
| Team | "Bilal ko add karo, number 0300 1234567" | Staff member added |
| Undo | "Galti ho gayi, cancel karo" | Last action within 15 min reversed |
| Several at once | "5000 ki sale hui aur 800 ka bijli ka bill diya" | Two entries, one reply |
| Stock | "Das bori cheeni li 30 hazar ki", "Godown mein 40 bori hain", "Jab 5 reh jayen batana" | Stock in/out with purchases and sales, counts, low-stock warning |
| Customer reminder | "Aslam ka number 0300…", "Aslam ko yaad dihani karao" | WhatsApp template to the customer with the amount due |

**Scheduled (no voice note needed):** a once-a-minute scheduler sends the owner and managers an evening summary (default 21:00 PKT, skipped on empty days) and reminds staff an hour before a task is due. Each job is claimed in the database first (`scheduled_runs` unique key, or a conditional update on `tasks.reminder_sent_at`), so several app instances never send it twice.

If the transcript is unclear (amount missing, unknown person), Awaaz asks one short question back instead of guessing.

## 4. Data model

- **businesses**: name, type (kiryana, pharmacy, tailor, …), optional dedicated WhatsApp number ID, reply language, voice replies on/off
- **members**: phone, name, role (`owner`, `manager`, `staff`), language, last inbound time (for the 24-hour rule)
- **parties**: customers and suppliers named in voice notes, created automatically
- **transactions**: type, amount in paisa (integer), party, item, quantity, category, who recorded it, source message, `voided_at` for undo
- **tasks**: title, assignee, due time, status, reminder sent time
- **products** / **stock_movements**: stock items and every change (linked to the purchase or sale that caused it)
- **scheduled_runs**: one row per scheduled job run (makes jobs run once)
- **messages**: every inbound message with transcript, detected language, status, reply (also short-term conversation context)
- **action_log**: what each message changed, used by undo
- **outbound_messages**: every reply sent (audit and tests)

Khata balance per party = credit given − payments received (customers), credit taken − payments made (suppliers). Cash in hand = sales + income + payments received − purchases − expenses − payments made.

## 5. Multi-business and onboarding

- **Dedicated number per business** (production): each business gets its own WhatsApp number. The webhook's `phone_number_id` selects the business; the sender's phone selects the member. Provision with `npm run admin -- create-business`.
- **Shared number** (pilots): one Awaaz number serves many businesses; the sender's phone selects the business. An unknown sender can register by voice ("Mera naam Ali hai, meri kiryana ki dukaan hai") when `ALLOW_SELF_SIGNUP=true`.
- **Roles**: owners and managers can do everything; staff can record sales, finish their own tasks and hear their own task list.

## 6. Reliability and safety

- **Idempotency**: Meta retries webhooks; a unique index on `wa_message_id` makes duplicates harmless.
- **Fast acknowledgement**: the webhook only saves and enqueues; the worker does the slow work.
- **Retries**: queue jobs retry 3 times with exponential backoff; final failures send the user a "please try again" voice note.
- **Atomic changes**: all actions from one voice note commit in one transaction.
- **Money as integers**: amounts are stored in paisa; no floating point.
- **Undo**: every change is logged; "undo" reverses the last message's changes within 15 minutes.
- **24-hour rule**: WhatsApp allows free-form messages only within 24 hours of a member's last message; outside it, staff notifications use an approved template.
- **Privacy**: audio is not stored after transcription; logs carry message IDs, not transcripts.
- **Flood and cost protection**: more than 30 messages in 10 minutes from one sender gets one warning, then is ignored; voice notes over ~3 MB are refused before transcription.

## 7. Deployment

`docker compose --profile app up -d --build` runs PostgreSQL, Redis and the app image (multi-stage `Dockerfile`, non-root user, health check). The API, worker and scheduler run in one Node.js process and can be split later. Expose `/webhook` over HTTPS and register it in the Meta app dashboard.

## 8. Roadmap

Done: daily summary, task reminders, stock tracking, customer payment reminders, flood protection, Docker image.

1. Measure language accuracy with real recordings from each pilot business (`npm run eval:nlu` plus real audio).
2. Photo of a bill or receipt → entry (image understanding).
3. Monthly report as a PDF sent on WhatsApp.
4. Web dashboard for an accountant (optional, read-only).
5. Fine-tuned speech model for Pashto, Sindhi and Saraiki accuracy.
