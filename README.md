# Veda Vidya

AI evaluation, question-paper generation and student analytics for schools and coaching institutes.

Veda Vidya is an independent rebuild of the kind of product offered by acadine.ai (see
[docs/REVERSE_ENGINEERING.md](docs/REVERSE_ENGINEERING.md) for what was learned and how it maps here).

## What it does

- **Marketing site:** home, about, contact (lead capture), login and signup.
- **AI question papers:** pick the board, class, topics, language, difficulty and sections. Claude writes original
  questions with answer keys, worked solutions and step-wise marking rubrics. Everything can be edited, cloned and printed.
- **AI answer-sheet evaluation:** upload phone photos or PDFs of each student's handwritten sheet. Claude reads the
  handwriting (English, Hindi and other scripts), marks every question against the rubric with partial credit, and writes
  feedback. Teachers review, override marks and re-evaluate.
- **Online (CBT) tests:** timed, with a question palette, mark-for-review, autosave, auto-submit, and +/− marking.
- **Results:** publish to students, export CSV, and share a parent report link that needs no login.
- **Analytics:** batch score trends, topic mastery, score distribution, leaderboard, and student report cards.
- **Mistake analysis:** every lost mark is tagged as a concept gap, careless slip, incomplete steps, presentation, or not
  attempted, with a one-line note. Students see "where the marks went" per test and across their report card. Teachers
  see the class breakdown, the weakest questions, and an AI **re-teach brief** (top misconceptions, an anonymised real wrong
  answer, a 10-minute re-teach plan, and a check question).
- **Fix-it practice:** when results are published, each student who lost marks gets 5–8 auto-marked questions aimed at
  exactly their mistakes, with instant explanations, plus a check-up after `PRACTICE_RETEST_DAYS` (default 7) on the same
  skills. Teachers see completion and the "test → check-up" improvement on those weak spots. This costs one extra AI call
  per student per published test.
- **Student profile:** each topic is shown as needs practice, improving or strong (or "not enough data yet" with fewer than two
  questions), with the main mistake and the questions that lost marks. Students practise those questions, and others on the
  topic from published tests they sat. Choices and numbers are checked by the app; written answers are compared with the
  solution. It uses no AI, and never shows a question that is also in a test whose results aren't out.
- **Teach again (staff):** for a class and a test (or its last five tests together), the topics to teach the whole class again, the
  ones for a small group and the ones that are fine, with marks lost, reasons, the costliest questions and who needs help.
  Printable, and worked out from saved marks without AI.
- **Institute management:** centres, batches, students (bulk add with generated logins), staff, a notice board, and
  roles for admins, teachers and students.

## Stack

| Part | Tech |
|---|---|
| Frontend | React 18, Vite, React Router, plain CSS design tokens, hand-rolled SVG charts |
| API | Node 22, Express, Zod validation, JWT auth, bcrypt |
| Database | SQLite via Node's built-in `node:sqlite` (file in `server/data/`) |
| AI | Anthropic Claude (`@anthropic-ai/sdk`), structured outputs, vision and PDF input |

## Run it

Requires Node 22.5 or newer.

```bash
npm install
```

```bash
cp server/.env.example server/.env   # then set JWT_SECRET
```

```bash
npm run seed    # demo institute: admin@demo.school / teacher1@demo.school / student, all with password demo1234
```

```bash
npm run dev     # web on http://localhost:5173, API on http://localhost:4000
```

Production: run `npm run build`, then `JWT_SECRET=... npm start`. That serves the built site and the API together on port 4000.

AI runs on the platform's Claude key (`PLATFORM_CLAUDE_KEY`) and is paid with credits: each institute gets free credits every
month, and the platform owner can add more on the Platform page. An institute can add its own Claude key in **Settings → AI engine**
instead; it is checked against the API, stored encrypted (AES-256-GCM, derived from `JWT_SECRET`), never sent back to the browser,
and then no credits are used. The public demo institute can never use AI, and its marks are prepared in advance.

### Uploads and background processing

- **Resumable uploads.** Files go to the server in 5 MB pieces (`/api/uploads`): each piece is retried with backoff,
  an interrupted upload resumes from the last piece received, and uploads can be cancelled. The browser checks
  type, size and page count first; the server checks again, including the real file type, page count,
  password protection and damage (poppler's `pdfinfo`).
- **Limits** (`server/src/lib/limits.ts`, shared with the browser via `/api/config`): question paper and answer key
  50 MB / 50 pages; one student's sheet 50 MB / 40 pages; a class scan (PDF or ZIP) 250 MB / 600 pages; photos 25 MB.
- **Documents and pages.** Every upload becomes a document; a background job turns PDFs, photos and ZIPs into page
  images (`pdftoppm`, sharp) and stores each page with its number, width and height.
- **Jobs.** Reading papers, generating papers, rendering pages, marking sheets and tagging sub-topics run as jobs in
  the SQLite `jobs` table: queued → processing → completed / failed, 3 tries with exponential backoff
  (10 s, 40 s…), errors stored and shown in the app. Jobs interrupted by a restart are picked up again.
  PDF parsing and AI calls never run inside a web request.
- **Storage.** All file access goes through `server/src/lib/storage.ts` (local disk today); a Cloudflare R2 / S3
  implementation of the same interface can be dropped in without other changes.

On a test, **Upload class answer sheets** takes one scanned PDF (or a ZIP) in roll-number order; once its pages are
ready, the teacher sets pages per student, unticks absentees and assigns them. **Upload by file name** accepts files
named by roll number (`7.jpg`, `7-1.jpg`, `Roll 12.pdf`), and each student's row has its own upload.

### Backups

A copy of the SQLite database is made daily with SQLite's online backup API into `BACKUP_DIR`
(default `DATA_DIR/backups`); the newest 14 are kept. Super-admins (`SUPER_ADMIN_EMAILS`) can run
`POST /api/admin/backup` and list copies with `GET /api/admin/backups`.

### Testing without an API key

`scripts/mock-claude.mjs` stands in for the Claude API (streaming, size limits, random 429/529 errors) and for the Resend
email API. One command runs every check against fresh servers (about 10 minutes):

```bash
scripts/run-all.sh
```

It runs, in order: typecheck and build; `scripts/unit-sheetmap.ts` (grouping scanned pages into students);
`scripts/unit-recheck.mts` (which answers get a second check, which pages are sent, how the two markings merge);
`scripts/unit-jobs.mts` (institutes take turns in the queue and one never takes every slot, "Claude is busy" doesn't use up a
sheet's tries, slow tries are stopped and their Claude requests cancelled, failures are recorded with stage, code and error ID);
`scripts/e2e-api.mjs` (about 650 checks over every endpoint, including uploads, marking, credits, institute isolation and cleanup);
`scripts/e2e-institute.mjs` (classes 8–12, 4 teachers, 21 tests, then all 125 students sign in and see only their own results);
`scripts/e2e-schools.mjs` (four schools marking at the same time: turn-taking, no data or errors seen across schools, credits,
a school whose key is revoked, no credits, a missing page, unreadable AI answers, a server bug and a browser crash, each with
the right code, stage, message and error ID); `scripts/e2e-restart.mjs` (marking resumes after the server is killed); and the
browser suites in Chromium (`e2e-ui-errors.mjs` covers the crash screen, the error log and offline / 502 / 500 messages):
`e2e-ui-shell.mjs` (menu, flyouts, search, toasts, skeletons, empty/error states, phones), `e2e-ui-phase2.mjs` (credits, Platform page,
courses, teacher notes), `e2e-ui-phase4.mjs` (every Phase 4 screen, from onboarding to class scan → review pages → marking → report
card → send reports) and `e2e-ui-phase5.mjs` (the demo, keyboard and focus, labels on every control, tablet layouts).

### When something breaks

Every problem leaves a trail you can follow from what the user saw:

- **Error IDs.** Every server error (500) and every sheet or job that fails for good gets an ID like `E-7F3K2Q`, shown to
  the user ("… · ref E-7F3K2Q"). Paste it into **Platform → Recent errors** to see what happened, where, for which
  institute and user, what the code means, and the stack trace. Browser crashes show the same kind of reference on a calm
  "Something went wrong on this page" screen (the menu keeps working) and are recorded too. Errors are kept 30 days.
- **Codes.** Each error has a stable code (`AI_KEY_REJECTED`, `AI_BUSY`, `AI_BAD_OUTPUT`, `PAGE_MISSING`, `JOB_TIMEOUT`,
  `NO_CREDITS`, `INTERNAL`…), listed with what to do in `server/src/lib/errors.ts`; the Platform page counts them per day.
- **Stages.** Marking a sheet goes through named stages (checking the paper → reading the pages → marking with AI →
  second check → working out the score → saving). A failure says the stage ("failed while reading the pages"), and the
  Platform page shows what each running job is doing right now.
- **Logs.** In production the server writes one JSON line per event (`http.error`, `http.slow`, `job.retry`, `job.busy`,
  `job.error`…) with the error ID, request ID, institute and job. Search Render's log viewer for an error ID or request
  ID. Every response carries an `X-Request-Id` header. `LOG_REQUESTS=1` logs every request; slow ones (over
  `SLOW_REQUEST_MS`, default 3000) are always logged.
- **Time limits.** A marking try that runs over `MARK_TIMEOUT_MS` (default 20 min) is stopped, its Claude request is
  cancelled, and it is retried; other jobs use `JOB_TIMEOUT_MS` (default 20 min).

### Load test (launch day)

`scripts/load-test.mjs` plays a launch day for 500 students (10 classes of 50) against a running server and the mock:
500 two-page sheets uploaded and marked (the mock answers in `LATENCY` ms and says "busy" above `MAX_IN_FLIGHT` requests
at once), all 500 students signing in during marking, everyone opening their report and sheet at once (1 in 5 downloading
the PDF), and all 500 taking an online test together. It prints median / 95th-percentile / slowest times and errors for
each step, and the server's peak memory (with `SERVER_PID`). `PLATFORM=1` uses the platform key and credits.

```bash
LATENCY=8000 MAX_IN_FLIGHT=10 node scripts/load-test.mjs
```

### Demo institute

`npm run seed` (and the Docker image on start, with `SEED_DEMO=true`) creates **Sunrise Academy**: 2 centres, 2 courses, 4 batches,
20 students, 3 question papers, three published online physics tests and one Maths unit test fully marked from realistic
handwritten answer sheets (drawn with the bundled Kalam font, OFL licence, in `server/assets/fonts`). Logins:
`admin@demo.school`, `teacher1@demo.school` and `student`, all with password `demo1234`. The demo is read-only and never uses AI.
An existing demo is left alone; start once with `DEMO_RESEED=true` to replace it with the current one, then remove the setting.

## Layout

```
server/src/
  ai/claude.ts       paper generation + answer-sheet evaluation (Claude)
  ai/schemas.ts      Zod schemas for papers, rubrics and evaluations
  routes/            public (auth, contact, parent report), org, papers, tests (incl. CBT), analytics
  db.ts              schema + helpers
  seed.ts            demo institute
web/src/
  pages/site/        marketing site, login, public report
  pages/app/         AppLayout (sidebar shell), dashboard, institute, papers, tests, practice, analytics, student + CBT
  components/ui.tsx  page header + breadcrumbs, skeletons, empty/error states, charts, hooks
  components/toast.tsx  toast notifications (useToast, useRun)
  components/icons.tsx  line icons
```

## Roles and security

| | Admin | Teacher | Student |
|---|---|---|---|
| Classes (batches), centres, staff, institute settings, Claude key | ✅ | view only | - |
| Add / edit students, reset one student's password | ✅ | ✅ | - |
| Remove students, reset a whole class's passwords | ✅ | - | - |
| Upload or generate papers, create tests, upload sheets, evaluate, review, publish | ✅ | ✅ | - |
| Delete a test after results are published | ✅ | - | - |
| See own published results, report card, notices; take online tests | - | - | ✅ |

Teachers see every class in their institute. Institutes never see each other's data.

- **Passwords and sessions:** bcrypt hashes; 7-day sessions sent only in the `Authorization` header, never in URLs. Changing or resetting a password signs out every other device.
- **Brute force:** per account (any network), per account and network, and a per-network cap high enough for a whole class on one Wi-Fi. Login time is the same whether or not an account exists.
- **Students** see their scores only after results are published, and only their own. Parent report links reveal only that student's marks and feedback, never the answer key.
- **Uploads:** type and content checked, photos re-encoded or size-checked, stored under random names, served only to staff of the same institute.
- **Headers:** a strict Content-Security-Policy (own scripts only), HSTS, frame blocking and nosniff. CORS is off in production.
- **Claude key:** checked before saving, AES-256-GCM encrypted, never returned to the browser. AI paper requests are capped at 30 an hour per institute.
- **The public demo institute** is read-only and can never use an API key.
- **Data safety:** a paper used by tests can't be deleted; deleting tests or students removes their files.
- **Spreadsheets:** CSV exports neutralise spreadsheet formulas.

Run `npm audit --omit=dev` before each release.

## Configuration (`server/.env`)

| Variable | Default | Purpose |
|---|---|---|
| `CLAUDE_MODEL_STRONG` / `_MID` / `_FAST` | `claude-opus-5-5` / `claude-sonnet-5-6` / `claude-haiku-5-5` | Models behind each tier. Each institute picks Mixed (Haiku marks, Sonnet reads papers and re-checks doubtful answers within a cost cap), Budget (Sonnet reads papers, Haiku marks, no second check: unsure answers are flagged for the teacher), Sonnet-only or Opus-only in Settings → AI engine |
| `JWT_SECRET` | dev value | **Required in production**. Also encrypts stored API keys, so if you change it, re-enter the key |
| `KEY_SECRET` | `JWT_SECRET` | Optional separate secret for encrypting institutes' own Claude keys. Set it so you can change `JWT_SECRET` (signing everyone out) without re-entering keys; if you change `KEY_SECRET` itself, keys must be re-entered |
| `ALLOW_SIGNUP` | `true` | Set `false` to stop strangers creating institutes from the login page |
| `SEED_DEMO` | `true` (Docker) | Creates the public demo institute on first start |
| `DEMO_RESEED` | empty | `true` replaces an existing demo institute with the current one on start (set once, then remove) |
| `EVAL_CONCURRENCY` | `16` | Answer sheets marked in parallel. Institutes take turns, so one school's big batch never holds up another's |
| `MARK_COST_CAP_INR` / `INR_PER_USD` | `10` / `95` | Most that marking one student may cost in Mixed mode for up to 4 pages (longer sheets in proportion), and the rate used. The Sonnet second check only gets what Haiku's marking leaves; answers it can't cover are flagged for the teacher if the AI was unsure |
| `AI_CONCURRENCY` | `20` | Most Claude requests at once on the platform key. The app also learns your Anthropic rate limit: each "busy" answer lowers the number for a while. Raise it if your Anthropic rate limits are higher (Console → Rate limits) |
| `AI_CONCURRENCY_OWN_KEY` | `4` | The same, for each institute's own key |
| `AI_BUSY_PAUSE_MS` | `20000` | Pause on a key after Claude stays busy through all retries |
| `JOB_BUSY_GIVE_UP_HOURS` | `6` | While Claude is busy, sheets wait in the queue (without using up their 3 tries) for up to this long |
| `PDF_CONCURRENCY` | `2` | Report PDFs with answer-sheet photos built at once (keeps memory in check when many parents download together) |
| `LOGIN_LIMIT_PER_NETWORK` / `JOIN_LIMIT_PER_NETWORK` | `3000` / `2000` | Sign-ins per 15 min and invite-link joins per hour from one internet connection (a whole school can share one) |
| `PRACTICE_CONCURRENCY` | `2` | Fix-it plans prepared in parallel |
| `PRACTICE_RETEST_DAYS` | `7` | Days before a student's Fix-it check-up unlocks |
| `PORT` | `4000` | API port |
| `DATA_DIR` | `server/data` | Database and uploaded sheets |
| `SUPER_ADMIN_EMAILS` | empty | Comma-separated emails of platform owners (Platform page: credits, prices, live system status, backups). Use emails that already have an account: sign-up doesn't verify email, so an unclaimed address could be taken by someone else (the server log warns about this) |
| `CLOUD_ENDPOINT` / `CLOUD_BUCKET` / `CLOUD_KEY_ID` / `CLOUD_SECRET_KEY` | empty | Keeps all data in S3-compatible storage (Backblaze B2, Cloudflare R2...), for a server without a disk such as Render Free. All four or none. The database is saved within about 10 s of a change (`CLOUD_SAVE_SECONDS`) and brought back at start (`npm run restore`, part of the Docker image); files are saved as they are uploaded. If the saved copy can't be read, the server refuses to start rather than start empty. `CLOUD_REGION` is only needed if it isn't in the endpoint |
| `BACKUP_DIR` / `BACKUP_KEEP` | `DATA_DIR/backups` / `14` | Where daily database backups go, and how many are kept |
| `RENDER_CONCURRENCY` | `1` | Uploads turned into page images in parallel (CPU and memory heavy) |
| `JOB_BACKOFF_SCALE` | `1` | Multiplies retry waits (tests use a small value) |
| `PLATFORM_CLAUDE_KEY` | empty | The platform's Claude key, used by every institute without its own key (paid with credits) |
| `RESEND_API_KEY` | empty | Resend key for emailing report cards (Send Reports). Without it, only WhatsApp links are offered |
| `REPORTS_FROM` | `Veda Vidya <reports@vedavidya.co>` | Sender of report emails; the domain must be verified in Resend |
| `APP_URL` | `https://app.vedavidya.co` | Public address used in links inside emails |
| `REPORT_EMAILS_PER_DAY` | `2000` | Most report emails one institute can send in a day |

## Deploy (app.vedavidya.co)

The app is one Docker container that serves the website, the app and the API. It needs a **persistent disk**
mounted at `/data` (database and uploaded answer sheets), so use Render, Railway or Fly.io rather than Vercel.

On Render, choose **New → Blueprint** and pick this repo, then add the Claude key in the app under Settings → AI engine. `render.yaml` sets up the service,
a 5 GB disk, a generated `JWT_SECRET` and the demo institute. Then go to **Settings → Custom Domains**, add `app.vedavidya.co`,
and create the CNAME record Render shows you at your DNS provider (GoDaddy).

Set `SEED_DEMO=false` once you onboard real institutes if you don't want the demo accounts.
