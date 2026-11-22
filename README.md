# Awaaz — آواز

**Run your business by sending WhatsApp voice notes.** Awaaz is a voice-first business assistant for small-business owners in Pakistan who may not read or write. There is no app and no screen: the owner and staff send voice notes in Urdu, Punjabi, Pashto, Sindhi, Saraiki or English to the business's WhatsApp number, and Awaaz keeps the books, the *khata* (customer credit), staff tasks and reports. It answers with a short voice note and text.

> "Aaj barah hazar ki sale hui, aur Aslam ko dhai hazar ka saman udhaar diya"
> → *"12,000 روپے کی سیل اور اسلم کو 2,500 روپے کا ادھار لکھ لیا۔ اسلم کا کل بقایا 2,500 روپے ہے۔"* (voice note + text)

Architecture: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)

## What it does

| Say | Awaaz does |
|---|---|
| "Aaj 12 hazar ki sale hui" | Records a cash sale |
| "Aslam ko 2500 ka udhaar diya" / "Aslam ne 1000 wapas kiye" | Updates Aslam's khata and tells you his balance |
| "800 ka bijli ka bill diya" | Records an expense |
| "Bilal ko bolo kal subah godown saaf kare" | Creates a task and sends Bilal a WhatsApp message |
| (Bilal) "Godown saaf ho gaya" | Closes the task and tells the owner |
| "Aaj ka hisaab batao" / "Is mahine kitna munafa hua" | Sales, expenses, profit and cash |
| "Kis kis se paise lene hain" | Everyone who owes money |
| "Bilal ko add karo, number 0300 1234567" | Adds a staff member |
| "Galti ho gayi, cancel karo" | Undoes the last voice note (15 minutes) |
| "Das bori cheeni li 30 hazar ki" | Records the purchase and adds 10 bori to stock (sales take it out) |
| "Jab 5 bori reh jaye to batana" / "Cheeni kitni baqi hai" | Low-stock warning level / stock report |
| "Aslam ka number 0300…" then "Aslam ko yaad dihani karao" | Sends Aslam a WhatsApp reminder of what he owes |

**Automatic, without being asked:**

- **Evening summary** (21:00 Pakistan time by default) to the owner and managers: sales, expenses, profit, cash, dues and low stock. Skipped on days with no entries.
- **Task reminders** to staff an hour before a task is due.

Several things in one voice note work too. If something essential is missing, Awaaz asks one short question instead of guessing.

## Stack

Node.js 20+ · TypeScript · Fastify · PostgreSQL (Drizzle ORM) · Redis + BullMQ (optional) · WhatsApp Cloud API · Vitest

Every external service is swappable through `.env`:

| Part | Zero-cost (default) | Paid option |
|---|---|---|
| Speech → text | Groq, Whisper large-v3 (free tier) | OpenAI `gpt-4o-transcribe` |
| Understanding + replies | Google Gemini (free tier, AI Studio key) | Claude `claude-opus-5-5` |
| Voice replies | Text replies | OpenAI text-to-speech |
| Messages to people who haven't written in 24 h | Held, delivered when they next write | Approved WhatsApp templates |
| Database / queue | Embedded PostgreSQL, in-process queue | PostgreSQL + Redis |

Free tiers have rate limits (Groq ≈ 20 requests/min, 2,000/day; Gemini's are shown in AI Studio) — plenty for a pilot. Google's free-tier terms allow it to use prompts to improve its products, so tell pilot businesses, or switch to a paid provider for real customer data.

## Zero-cost setup

1. **Groq key**: sign up at [console.groq.com](https://console.groq.com/) → *API Keys*.
2. **Gemini key**: [aistudio.google.com](https://aistudio.google.com/) → *Get API key*.
3. **WhatsApp test number**: [developers.facebook.com](https://developers.facebook.com/) → create an app → add *WhatsApp* → copy the temporary access token and *Phone number ID*, and add up to 5 recipient phones.
4. Copy `.env.example` to `.env` and fill `GROQ_API_KEY`, `GEMINI_API_KEY`, `WHATSAPP_ACCESS_TOKEN`, `WHATSAPP_PHONE_NUMBER_ID`.
5. Run `npm run dev` on your laptop and expose it for free with `cloudflared tunnel --url http://localhost:3000`; put `https://<tunnel>/webhook` and your `WHATSAPP_VERIFY_TOKEN` in the Meta webhook settings.

## Quick start (no keys needed)

```powershell
npm install
npm test
```

The tests run the whole pipeline (webhook → queue → speech → understanding → database → reply) against an embedded PostgreSQL with fake WhatsApp, speech and language services, across three businesses: a grocery store, a tailor and a poultry farm.

## Try it in the terminal

Needs Claude credentials (`ANTHROPIC_API_KEY` in `.env`, or `ant auth login`). Typed text stands in for the voice-note transcript.

```powershell
npm run sim
```

```
[+923001234567] > aaj barah hazar ki sale hui aur aslam ko dhai hazar udhaar diya
  reply (text): آج 12,000 روپے کی سیل اور اسلم کو 2,500 روپے کا ادھار درج کر لیا۔
[+923001234567] > bilal ko add karo number 03004444444
[+923001234567] > /as 03004444444
[+923004444444] > mere kaam batao
```

## Run with real WhatsApp

1. **Services**: `docker compose up -d` (PostgreSQL + Redis), then copy `.env.example` to `.env`.
2. **Meta app**: in [Meta for Developers](https://developers.facebook.com/), create an app with the WhatsApp product. Copy the *Phone number ID*, a permanent *access token* and the *app secret* into `.env`.
3. **Keys**: add `OPENAI_API_KEY` (speech) and `ANTHROPIC_API_KEY` (understanding).
4. **Database**: `npm run db:migrate`.
5. **Start**: `npm run dev`, and expose port 3000 over HTTPS (e.g. `cloudflared tunnel --url http://localhost:3000`).
6. **Webhook**: in the Meta dashboard set the callback URL to `https://<your-tunnel>/webhook`, the verify token to `WHATSAPP_VERIFY_TOKEN`, and subscribe to `messages`.
7. **Templates**: create and get approval for `task_assigned`, `task_update`, `task_reminder`, `daily_summary` and `payment_reminder` (suggested bodies are in `.env.example`). WhatsApp requires them for messages to people who haven't written in the last 24 hours, and for every message to customers.
8. **Business**: register one (or let a new user register by voice on a shared number):

```powershell
npm run admin -- create-business --name "Ali Kiryana Store" --type kiryana --owner-name Ali --owner-phone 03001234567 --wa-number-id <PHONE_NUMBER_ID>
npm run admin -- add-member --business "Ali Kiryana Store" --name Bilal --phone 03004444444
npm run admin -- list
```

Each business can have its **own WhatsApp number** (pass `--wa-number-id`), or several businesses can share one number (the sender's phone picks the business).

## Deploy with Docker

```powershell
docker compose --profile app up -d --build
```

This runs PostgreSQL, Redis and the app (API, worker and scheduler in one process). Put the keys in `.env`; in production the app refuses to start without `WHATSAPP_APP_SECRET`, `DATABASE_URL` and `REDIS_URL`. Run migrations once with `docker compose run --rm app node dist/scripts/migrate.js`.

## Testing language understanding

`eval/cases.json` holds transcripts in Urdu (Roman and Urdu script), Punjabi, Pashto, Sindhi, Saraiki and mixed English, from different kinds of business, each with the expected actions. It runs against whichever provider `.env` selects (free with a Gemini key; it pauses between cases to stay under free-tier limits):

```powershell
npm run eval:nlu
npm run eval:nlu -- ps- sd-
```

Native speakers should review and extend these cases, especially the Pashto, Sindhi and Saraiki ones, and add real voice recordings from each pilot business.

## Scripts

| Command | What it does |
|---|---|
| `npm run dev` | API + worker with auto-reload |
| `npm run build` / `npm start` | Compile and run in production |
| `npm test` | Unit and end-to-end tests (offline) |
| `npm run sim` | Terminal chat with the assistant |
| `npm run admin -- …` | Create businesses and members |
| `npm run db:generate` / `npm run db:migrate` | Create / apply database migrations |
| `npm run eval:nlu` | Language-understanding accuracy against real Claude |

## Project layout

```
src/
  app.ts                 webhook API (verification, signature check, idempotent intake)
  server.ts              process entry: config, database, queue, providers
  container.ts           builds real or fake providers from config
  pipeline/              handle-message (orchestration) and executor (actions → database)
  nlu/                   action schema, prompts, Claude extractor and reply composer
  speech/                speech-to-text / text-to-speech (OpenAI + fakes)
  whatsapp/              webhook parsing, Cloud API client, fake messenger
  domain/                ledger and khata, stock, tasks, members, undo
  db/                    Drizzle schema and connection
  queue/                 BullMQ and in-process queues
  scheduler/             daily summaries and task reminders
scripts/                 simulator, admin CLI, migrations, language eval
tests/                   unit and end-to-end tests
eval/cases.json          multilingual understanding test set
```
