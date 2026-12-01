// Browser checks for errors: when a screen crashes the person sees a calm message with a reference (and the menu
// still works), the crash reaches the error log with its stack, and the owner finds it on the Platform page by that
// reference. Also: no internet, the server restarting (502) and a server error (500 with an error ID) each give a
// clear message instead of a blank page.
// Needs: the built web app served by a FRESH server with SUPER_ADMIN_EMAILS=root-admin@example.com.
// Usage: node scripts/e2e-ui-errors.mjs
import { createRequire } from "node:module";
const require = createRequire(new URL("../server/package.json", import.meta.url));
const { chromium } = require("playwright");

const BASE = process.env.BASE ?? "http://localhost:4300";
const API = `${BASE}/api`;
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) pass++; else { fail++; console.log("  ✗", m); } };
const log = (m) => console.log(m);
async function call(method, p, { token, body } = {}) {
  const h = {}; if (token) h.Authorization = `Bearer ${token}`; if (body !== undefined) h["Content-Type"] = "application/json";
  const r = await fetch(API + p, { method, headers: h, body: body !== undefined ? JSON.stringify(body) : undefined });
  const t = await r.text(); let d; try { d = JSON.parse(t); } catch { d = t; }
  return { status: r.status, data: d };
}
const s = Date.now().toString(36);
const reg = await call("POST", "/auth/register", { body: { institute: `Error Academy ${s}`, name: "Err Admin", email: `err-admin-${s}@example.com`, password: "Err-admin#2026" } });
const admin = reg.data.token;
const rootReg = await call("POST", "/auth/register", { body: { institute: "Platform", name: "Platform Owner", email: "root-admin@example.com", password: "root-pass-123" } });
const root = rootReg.data.token ?? (await call("POST", "/auth/login", { body: { identifier: "root-admin@example.com", password: "root-pass-123" } })).data.token;
ok(Boolean(admin && root), "school admin and platform owner signed in");

const browser = await chromium.launch();
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
const page = await ctx.newPage();
const pageErrors = [];
page.on("pageerror", (e) => pageErrors.push(e.message));
await page.goto(`${BASE}/login`);
await page.evaluate((t) => localStorage.setItem("vedavidya_token", t), admin);

log("▸ A screen crashes (the server sends data it can't use)");
await page.route("**/api/tests", (r) => r.request().method() === "GET" ? r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ broken: true }) }) : r.continue());
await page.goto(`${BASE}/app/tests`);
const alert = page.getByRole("alert").filter({ hasText: "Something went wrong on this page" });
await alert.waitFor({ timeout: 10000 }).catch(() => {});
ok(await alert.isVisible(), "a calm error message instead of a blank page");
await page.waitForFunction(() => /Reference: E-/.test(document.body.innerText), null, { timeout: 10000 }).catch(() => {});
const ref = (await alert.innerText()).match(/E-[2-9A-HJ-NP-Z]{8}/)?.[0];
ok(Boolean(ref), `the message shows a reference to quote (${ref})`);
ok(await page.getByRole("button", { name: "Reload the page" }).isVisible(), "…and a reload button");
ok(await page.locator("nav").first().isVisible(), "the menu still works (only the page area shows the error)");
await page.unroute("**/api/tests");
await page.getByRole("link", { name: /Overview|Home|Dashboard/i }).first().click().catch(() => {});
await page.waitForTimeout(800);
ok(!(await alert.isVisible().catch(() => false)), "moving to another page clears the error");

log("▸ The owner finds that crash by its reference");
if (ref) {
  const d = (await call("GET", `/admin/errors/${ref}`, { token: root })).data;
  ok(d.source === "client" && d.org === `Error Academy ${s}` && /\/app\/tests/.test(d.route ?? "") && /Component stack/.test(d.detail ?? ""), `error log has who, where and the component stack (${d.route})`);
  const owner = await ctx.newPage();
  await owner.goto(`${BASE}/login`);
  await owner.evaluate((t) => localStorage.setItem("vedavidya_token", t), root);
  await owner.goto(`${BASE}/app/platform`);
  await owner.getByText("Recent errors").waitFor({ timeout: 15000 });
  await owner.getByLabel("Search errors").fill(ref);
  await owner.getByRole("button", { name: "Search", exact: true }).click();
  const row = owner.locator("tr", { hasText: ref });
  await row.waitFor({ timeout: 10000 }).catch(() => {});
  ok(await row.isVisible(), "Platform → Recent errors finds it by reference");
  await row.click();
  const detail = owner.getByRole("region", { name: `Error ${ref}` });
  await detail.waitFor({ timeout: 10000 }).catch(() => {});
  ok(await detail.isVisible() && /What it means:/.test(await detail.innerText()) && /Component stack/.test(await detail.innerText()), "clicking it shows what it means and the technical detail");
  await owner.close();
}

log("▸ No internet / server restarting / server error: clear messages");
const toastOrError = async () => (await page.locator("body").innerText());
await page.route("**/api/batches", (r) => r.abort("internetdisconnected"));
await page.goto(`${BASE}/app/batches`);
await page.waitForFunction(() => /Couldn.t reach the server|You.re offline/.test(document.body.innerText), null, { timeout: 10000 }).catch(() => {});
ok(/Couldn.t reach the server|You.re offline/.test(await toastOrError()), "no connection → \"Couldn't reach the server\"");
await page.unroute("**/api/batches");
await page.route("**/api/batches", (r) => r.fulfill({ status: 502, contentType: "text/html", body: "<html>Bad gateway</html>" }));
await page.goto(`${BASE}/app/batches`);
await page.waitForFunction(() => /isn.t answering right now/.test(document.body.innerText), null, { timeout: 10000 }).catch(() => {});
ok(/isn.t answering right now/.test(await toastOrError()), "server restarting (502) → \"The server isn't answering right now… try again in a minute\"");
await page.unroute("**/api/batches");
await page.route("**/api/batches", (r) => r.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "Something went wrong on our side. Please try again. (ref E-TESTREF2)", error_id: "E-TESTREF2" }) }));
await page.goto(`${BASE}/app/batches`);
await page.waitForFunction(() => /E-TESTREF2/.test(document.body.innerText), null, { timeout: 10000 }).catch(() => {});
ok(/ref E-TESTREF2/.test(await toastOrError()), "server error → the message shows its reference");
await page.unroute("**/api/batches");
await page.goto(`${BASE}/app/batches`);
await page.waitForTimeout(1000);
ok(!/E-TESTREF2|isn.t answering/.test(await toastOrError()), "back to normal once the server answers");

ok(pageErrors.filter((m) => !/broken|is not a function|Cannot read|map|filter/.test(m)).length === 0, `no other script errors (${pageErrors.join(" | ").slice(0, 200)})`);
await browser.close();
console.log(fail ? `✗ ${fail} failed, ${pass} passed` : `✓ ${pass} checks passed, 0 failed`);
process.exit(fail ? 1 : 0);
