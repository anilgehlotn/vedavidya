// Job queue checks: institutes take turns, "Claude is busy" doesn't use up a try, real failures still stop after 3.
// Usage: cd server && npx tsx ../scripts/unit-jobs.mts   (uses a throwaway database)
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "vv-jobs-"));
process.env.JOB_BACKOFF_SCALE = "0.002";
const { run, one } = await import("../server/src/db.js");
const { registerJob, enqueueJob, startJobs, PermanentError } = await import("../server/src/lib/jobs.js");

let pass = 0, fail = 0;
const ok = (c: unknown, m: string) => { if (c) pass++; else { fail++; console.log("  ✗", m); } };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
for (const o of ["org_a", "org_b"]) run("INSERT INTO orgs (id, name) VALUES (?, ?)", o, o);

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

startJobs();
const status = (id: string) => one<{ status: string; attempts: number }>("SELECT status, attempts FROM jobs WHERE id = ?", id)!;
for (let i = 0; i < 400; i++) {
  if (order.length === 22 && status(busyId).status === "completed" && status(flakyId).status === "failed" && status(permId).status === "failed") break;
  await sleep(50);
}
const firstB = order.findIndex((x) => x.startsWith("B"));
ok(order.length === 22, `all fairness jobs ran (${order.length}/22)`);
ok(firstB >= 0 && firstB <= 3, `the second institute's first job starts early (position ${firstB + 1} of 22), not after all 20 of the first's`);
ok(order.filter((x) => x.startsWith("B")).every((x) => order.indexOf(x) < 8), "both of the second institute's jobs run within the first 8");
ok(status(busyId).status === "completed" && busyCalls === 6, `"busy" job retried until it worked (${busyCalls} calls, status ${status(busyId).status})`);
ok(status(busyId).attempts <= 1, `"busy" answers didn't use up its tries (attempts ${status(busyId).attempts})`);
ok(status(flakyId).status === "failed" && flaky === 3, `a real failure stops after 3 tries (${flaky})`);
ok(status(permId).status === "failed" && perm === 1, `a permanent failure stops at once (${perm})`);
ok(failed.includes("flaky") && failed.includes("perm"), "onFail runs for both");
console.log(fail ? `✗ ${fail} job-queue checks failed` : `✓ ${pass} job-queue checks passed`);
process.exit(fail ? 1 : 0);
