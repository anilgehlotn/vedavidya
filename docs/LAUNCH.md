# Launch checklist

Everything below is done in the Render dashboard, the Anthropic Console and the app itself. Nothing needs code.

## 1. Render (before schools sign up)

- **Plan: Standard or bigger.** Starter has 512 MB of memory; the 500-student load test peaks at about 650 MB, so Starter
  would crash on a busy day. Standard (2 GB) has room to spare. Settings → Instance type.
- **Disk: 25 GB or more.** Answer-sheet photos take about 1–3 MB per student per test. The Platform page shows free space
  and warns when it runs low. Disks → Size (it can grow later, never shrink).
- **Environment variables** (Environment tab):
  - `PLATFORM_CLAUDE_KEY`: your Anthropic API key.
  - `SUPER_ADMIN_EMAILS`: your own login email. Use an email that already has an account here: sign-up doesn't verify
    email, so an address nobody has claimed could be taken by someone else.
  - `EVAL_CONCURRENCY=16`, `AI_CONCURRENCY=20` (the new defaults; set them if your service still has the old value 3).
  - `RESEND_API_KEY` and `REPORTS_FROM` for emailing report cards (optional on day one: WhatsApp links work without it).
- After saving, Render redeploys. Open **Platform** in the app: the System status card should show the platform key as set.

### Trying it on Render's Free plan

Free servers lose all files when they sleep (15 minutes without visitors), restart or are updated. To keep data, use a free
storage account such as Backblaze B2:

1. Create an account, then a **private** bucket. Note its **endpoint** (like `s3.us-west-004.backblazeb2.com`).
2. Create an **application key** for that bucket with read and write access (not the master key). Copy both parts.
3. In Render → Environment add `CLOUD_ENDPOINT`, `CLOUD_BUCKET`, `CLOUD_KEY_ID`, `CLOUD_SECRET_KEY`, and save.
4. Open `/api/health` on the site: it should say `"storage":"cloud"`.

Keep `JWT_SECRET` unchanged, or saved Claude keys can't be read. Changes made in the last ~10 seconds before a crash, or while
an update is switching servers, can be lost, and marking pauses while the server sleeps. A paid plan with a disk has neither limit.

## 2. Anthropic (Console → Settings → Limits)

- Your account's **rate-limit tier** decides how fast big batches are marked. New accounts can start on an
  **Evaluation** tier with lower limits; Anthropic raises them automatically as the account builds usage history (then
  Start, Build, Scale). Check Console → **Rate limits** for your current numbers, and use **Request tier increase** there
  if you need more before a big day. Each tier also has a monthly spend cap (Start: $500).
- **Money:** prepaid credits are what the calls are paid from. Set a monthly **spend limit** (Console → Spend limits) so a
  mistake can never run up a bill. Settings → AI engine in the app shows this month's AI cost.
- The app adapts to whatever your limit is: when Claude says "busy", it sends fewer requests at once and the sheets wait
  in the queue (they don't fail and don't lose their tries). A low tier only means marking takes longer.

## 3. Each new school

- **Credits.** Each school gets 300 free credits a month by default; marking one sheet costs 1 credit (+1 per 8 pages over 8).
  Marking a test needs the whole class's credits up front, so a school with 500 students needs 500+ credits before its
  first test: Platform → Add credits. Or the school adds its own Claude key in Settings → AI engine (no credits used).
- Hand out logins with **Students → Reset logins** for each class, or share an **invite link** (a whole school can join from
  one Wi-Fi network).

## 4. On the day

- Keep the **Platform** page open: System status refreshes every 15 seconds and shows sheets waiting, sheets marked and
  failed, what Claude is doing (and whether it said "busy"), memory and disk.
- A sheet that fails for good is refunded automatically and can be marked again from the test page.
- **Back up now** on the Platform page before you start; daily backups also run on their own (14 kept).

## If something goes wrong

- A teacher or parent sees a message ending in **"ref E-…"** (or "Reference: E-…" on an error screen). Ask them for it.
- Open **Platform → Recent errors**, paste the reference, and click it: it says what happened, where (for marking, the
  stage, e.g. "reading the pages"), for which institute and person, what the code means and what to do, plus the
  technical detail for a developer.
- Common ones: `AI_KEY_REJECTED` (check `PLATFORM_CLAUDE_KEY` on Render, or the school's own key), `AI_NO_CREDIT` (top up
  the Anthropic account), `AI_BUSY` (only slower, nothing to do unless it lasts), `PAGE_MISSING` (re-upload that sheet),
  `NO_CREDITS` (add credits to the school on the Platform page).
- Failed sheets are refunded automatically; fix the cause and mark them again from the test page.

## What was load-tested

`scripts/load-test.mjs` (500 students, 10 classes, server limited to one CPU core):

| | Result |
|---|---|
| 500 two-page sheets uploaded and processed | 11 s |
| 500 sheets marked (mock Claude, 8 s per answer, limited to 10 at once) | 16 min, 0 failed |
| 500 students signing in at the same moment | 11 s median (pages keep working meanwhile: 4 ms median) |
| 500 students opening their report and sheet at once | report 0.6 s median, sheet image 3.6 s, 0 errors |
| 100 parents downloading the PDF at once | 3.9 s median, 0 errors |
| 500 students taking an online test together | autosave 11 ms median, all 500 scored |
| Server memory, peak | about 650 MB |
