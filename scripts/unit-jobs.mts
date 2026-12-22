// Job queue checks: institutes take turns (and one never takes every slot), "Claude is busy" doesn't use up a try, real
// failures still stop after 3, slow tries are stopped (and their work cancelled), a stuck try frees its slot, and a
// final failure is recorded with its stage, code and an error ID.
// Usage: cd server && npx tsx ../scripts/unit-jobs.mts   (uses a throwaway database)
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "vv-jobs-"));
process.env.JOB_BACKOFF_SCALE = "0.002";
process.env.LOG_QUIET = "1";
const { run, one } = await import("../server/src/db.js");
const { registerJob, enqueueJob, startJobs, PermanentError, stage, jobContext } = await import("../server/src/lib/jobs.js");

let pass = 0, fail = 0;
const ok = (c: unknown, m: string) => { if (c) pass++; else { fail++; console.log("  ✗", m); } };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
for (const o of ["org_a", "org_b", "org_c", "org_d"]) run("INSERT INTO orgs (id, name) VALUES (?, ?)", o, o);

// 1. Fairness: A queues 20 jobs first, then B queues 2. With 2 running at a time, B's jobs must not wait for all of A's.
const order: string[] = [];
registerJob<{ org: string; n: number }>("t_fair", { concurrency: 2, run: async ({ org, n }) => { order.push(`${org}${n}`); await sleep(20); } });
for (let i = 0; i < 20; i++) enqueueJob("t_fair", { org: "A", n: i }, { orgId: "org_a" });
for (let i = 0; i < 2; i++) enqueueJob("t_fair", { org: "B", n: i }, { orgId: "org_b" });

// 2. Busy: fails as "busy" 5 times (more than max tries), then works. It must finish, with its tries unused.
let busyCalls = 0;
registerJob("t_busy", { concurrency: 1, run: async () => { if (++busyCalls <= 5) throw Object.assign(new Error("Claude is busy"), { retryable: true, busy: true }); return "done"; } });
const busyId = enqueueJob("t_busy", {}, { orgId: "org_a" });

// 3. A real (retryable) failure still stops after max tries; a permanent one at once.
let flaky = 0, perm = 0;
const failed: string[] = [];
registerJob("t_flaky", { concurrency: 1, run: async () => { flaky++; throw Object.assign(new Error("boom"), { retryable: true }); }, onFail: () => failed.push("flaky") });
registerJob("t_perm", { concurrency: 1, run: async () => { perm++; throw new PermanentError("bad file"); }, onFail: () => failed.push("perm") });
const flakyId = enqueueJob("t_flaky", {}, { orgId: "org_a" });
const permId = enqueueJob("t_perm", {}, { orgId: "org_a" });

// 4. Time limit: the first try hangs until it is stopped (and sees its stop signal); the second try works.
let slowTries = 0, sawAbort = false;
registerJob("t_slow", { concurrency: 1, timeoutMs: 150, run: async () => {
  if (++slowTries === 1) { await new Promise<void>((r) => jobContext()!.signal.addEventListener("abort", () => { sawAbort = true; r(); })); throw new Error("stopped"); }
  return "ok";
} });
const slowId = enqueueJob("t_slow", {}, { orgId: "org_a" });

// 5. A try that ignores its stop signal still frees its slot: the next job of that type runs.
let hangRan = 0;
registerJob<{ n: number }>("t_hang", { concurrency: 1, timeoutMs: 150, run: async ({ n }) => { hangRan++; if (n === 1) await new Promise(() => {}); return "ok"; } });
const hang1 = enqueueJob("t_hang", { n: 1 }, { orgId: "org_a", maxAttempts: 1 });
const hang2 = enqueueJob("t_hang", { n: 2 }, { orgId: "org_a" });

// 6. Final failure: stage, code and error ID reach the job row, the error log and the onFail handler.
let failInfo: any = null, failMsg = "";
registerJob<{ attempt: string }>("t_stage", {
  concurrency: 1, describe: ({ attempt }) => `sheet ${attempt}`,
  run: async () => { stage("checking the paper"); stage("reading the pages"); throw new PermanentError("page 2 is missing", "PAGE_MISSING"); },
  onFail: (_p, msg, _job, info) => { failMsg = msg; failInfo = info; },
});
const stageId = enqueueJob("t_stage", { attempt: "att_x" }, { orgId: "org_b" });

// 7. One institute never takes every slot (8 slots: at most 7 for one school), so another starts at once.
let peakC = 0, activeC = 0, dStartedWhileCBusy = false;
registerJob<{ org: string }>("t_cap", { concurrency: 8, run: async ({ org }) => {
  if (org === "C") { activeC++; peakC = Math.max(peakC, activeC); await sleep(120); activeC--; }
  else dStartedWhileCBusy = activeC > 0;
} });
for (let i = 0; i < 20; i++) enqueueJob("t_cap", { org: "C" }, { orgId: "org_c" });

// 8. The server went down on a job's last try: it isn't started (and paid for) again; one with tries left is.
let crashRan = 0; let crashMsg = "";
registerJob<{ n: number }>("t_crash", { concurrency: 1, run: async () => { crashRan++; }, onFail: (_p, msg) => { crashMsg = msg; } });
const crash1 = enqueueJob("t_crash", { n: 1 }, { orgId: "org_a" }), crash2 = enqueueJob("t_crash", { n: 2 }, { orgId: "org_a" });
run("UPDATE jobs SET status = 'processing', attempts = 3 WHERE id = ?", crash1);
run("UPDATE jobs SET status = 'processing', attempts = 1 WHERE id = ?", crash2);

startJobs();
await sleep(30);
enqueueJob("t_cap", { org: "D" }, { orgId: "org_d" });
const status = (id: string) => one<{ status: string; attempts: number }>("SELECT status, attempts FROM jobs WHERE id = ?", id)!;
const allDone = () => order.length === 22 && status(busyId).status === "completed" && status(flakyId).status === "failed" && status(permId).status === "failed"
  && status(slowId).status === "completed" && status(hang1).status === "failed" && status(hang2).status === "completed" && status(stageId).status === "failed";
for (let i = 0; i < 400 && !allDone(); i++) await sleep(50);
const firstB = order.findIndex((x) => x.startsWith("B"));
ok(order.length === 22, `all fairness jobs ran (${order.length}/22)`);
ok(firstB >= 0 && firstB <= 3, `the second institute's first job starts early (position ${firstB + 1} of 22), not after all 20 of the first's`);
ok(order.filter((x) => x.startsWith("B")).every((x) => order.indexOf(x) < 8), "both of the second institute's jobs run within the first 8");
ok(status(busyId).status === "completed" && busyCalls === 6, `"busy" job retried until it worked (${busyCalls} calls, status ${status(busyId).status})`);
ok(status(busyId).attempts <= 1, `"busy" answers didn't use up its tries (attempts ${status(busyId).attempts})`);
ok(status(flakyId).status === "failed" && flaky === 3, `a real failure stops after 3 tries (${flaky})`);
ok(status(permId).status === "failed" && perm === 1, `a permanent failure stops at once (${perm})`);
ok(failed.includes("flaky") && failed.includes("perm"), "onFail runs for both");
ok(status(slowId).status === "completed" && slowTries === 2 && sawAbort, `a try over its time limit is stopped (its work sees the stop signal) and retried (${slowTries} tries)`);
ok(status(hang1).status === "failed" && status(hang2).status === "completed" && hangRan === 2, "a stuck try that ignores the stop still frees its slot for the next job");
const hangErr = one<{ last_error: string }>("SELECT last_error FROM jobs WHERE id = ?", hang1)!.last_error;
ok(/^\[JOB_TIMEOUT\]/.test(hangErr) && /ref E-/.test(hangErr), `timed-out job records JOB_TIMEOUT and an error ID (${hangErr})`);
const sj = one<{ stage: string; last_error: string }>("SELECT stage, last_error FROM jobs WHERE id = ?", stageId)!;
ok(sj.stage === "reading the pages", `the job row keeps the stage it failed in (${sj.stage})`);
ok(failInfo?.code === "PAGE_MISSING" && failInfo?.stage === "reading the pages" && /^E-[2-9A-HJ-NP-Z]{8}$/.test(failInfo?.errorId ?? ""), `onFail gets code, stage and error ID (${JSON.stringify(failInfo)})`);
ok(failMsg === `page 2 is missing · ref ${failInfo?.errorId}`, `onFail's message ends with the reference ("${failMsg}")`);
const logged = one<{ code: string; ref: string; job_id: string; org_id: string; detail: string }>("SELECT code, ref, job_id, org_id, detail FROM error_log WHERE id = ?", failInfo?.errorId);
ok(logged?.code === "PAGE_MISSING" && logged.job_id === stageId && logged.org_id === "org_b" && /sheet att_x · stage: reading the pages · try 1 of 3/.test(logged.ref) && /PermanentError|page 2/.test(logged.detail),
  `error log row: code, job, institute, "what · stage · try", stack (${logged?.ref})`);
for (let i = 0; i < 100 && (activeC > 0 || !dStartedWhileCBusy); i++) await sleep(20);
for (let i = 0; i < 40 && status(crash2).status !== "completed"; i++) await sleep(50);
ok(status(crash1).status === "failed" && crashRan === 1 && /stopped 3 times.*ref E-/.test(crashMsg), `no endless paid restarts after a crash (${status(crash1).status}, ran ${crashRan}: ${crashMsg})`);
ok(status(crash2).status === "completed", "an interrupted job with tries left is finished after the restart");
ok(peakC === 7, `one school used at most 7 of 8 slots (${peakC})`);
ok(dStartedWhileCBusy, "a second school's job started while the first still had work running");
console.log(fail ? `✗ ${fail} job-queue checks failed` : `✓ ${pass} job-queue checks passed`);
process.exit(fail ? 1 : 0);
