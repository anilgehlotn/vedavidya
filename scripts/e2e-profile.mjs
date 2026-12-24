// Student profile: topic levels, the questions to practise, what must stay hidden, and practising on a phone.
// Usage: npm -w web run build, then node scripts/e2e-profile.mjs [folder for screenshots]   (own server, throwaway data, no AI)
import { spawn } from "node:child_process";
import fs from "node:fs"; import os from "node:os"; import path from "node:path"; import { fileURLToPath } from "node:url";
import { createRequire } from "node:module"; import { DatabaseSync } from "node:sqlite";
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."), { chromium } = createRequire(import.meta.url)("playwright");
const PORT = process.env.PROFILE_PORT ?? "6300", BASE = `http://localhost:${PORT}`, DATA = fs.mkdtempSync(path.join(os.tmpdir(), "vv-profile-")), SHOTS = process.argv[2];
let pass = 0, fail = 0; const ok = (c, m) => { if (c) pass++; else { fail++; console.log("  ✗", m); } };
// No key and an address nothing listens on: the profile has to work without any AI.
const server = spawn("node", ["--import", "tsx", "src/index.ts"], { cwd: path.join(ROOT, "server"), stdio: "ignore", env: { ...process.env, NODE_ENV: "production", JWT_SECRET: "test-secret-0123456789abcdef0123456789abcdef", DATA_DIR: DATA, PORT, ALLOW_SIGNUP: "true", PLATFORM_CLAUDE_KEY: "", ANTHROPIC_BASE_URL: "http://localhost:9" } });
const call = async (method, p, token, body) => { const r = await fetch(`${BASE}/api${p}`, { method, headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body && JSON.stringify(body) }); return { status: r.status, data: await r.json().catch(() => null) }; };
let browser;
try {
  for (let i = 0; i < 80 && !(await fetch(`${BASE}/api/health`).then((r) => r.ok, () => false)); i++) await new Promise((r) => setTimeout(r, 250));
  const T = (await call("POST", "/auth/register", null, { institute: "Profile School", name: "Head", email: "head@example.com", password: "Head-pass#2026" })).data.token;
  const batch = (await call("POST", "/batches", T, { name: "Class 10 A", course: "CBSE" })).data.id;
  const made = (await call("POST", "/students/bulk", T, { batch_id: batch, csv: "Riya Test,1\nArun Test,2" })).data.created;
  const login = async (u) => (await call("POST", "/auth/login", null, { identifier: u.username, password: u.password })).data?.token;
  const [riya, arun] = [await login(made[0]), await login(made[1])]; ok(riya && arun, "students can log in");
  const q = (id, topic, text, o = {}) => ({ id, type: "short", text, options: [], correct_option: null, numeric_answer: null, marks: 4, negative_marks: 0, difficulty: "easy", topic, solution: `Worked solution of ${id}`, rubric: [{ step: "Right method", marks: 4 }], ...o });
  const mcq = { type: "mcq", options: ["45°", "60°", "90°", "180°"], correct_option: 2 }, num = { type: "numeric", numeric_answer: 2 };
  const makeTest = async (title, questions, marks, publish) => { // marks: { studentIndex: { questionId: [awarded, mistake, note] } }
    const paper = (await call("POST", "/papers", T, { title, subject: "Maths", duration_min: 60, sections: [{ name: "A", instructions: "", questions }] })).data;
    const id = (await call("POST", "/tests", T, { title, paper_id: paper.id, mode: "offline", batch_ids: [batch] })).data.id;
    const atts = (await call("GET", `/tests/${id}`, T)).data.attempts, db = new DatabaseSync(path.join(DATA, "vedavidya.db"));
    for (const [k, m] of Object.entries(marks)) {
      const ev = { questions: questions.map((x) => { const [got, mistake = got < x.marks ? "concept" : "none", note = ""] = m[x.id] ?? [x.marks]; return { question_id: x.id, attempted: true, transcription: "", steps: [], marks_awarded: got, max_marks: x.marks, feedback: "", confidence: "high", mistake_type: mistake, mistake_note: note, annotations: [] }; }), strengths: [], gaps: [], overall_feedback: "", student_name_on_sheet: null };
      db.prepare("UPDATE attempts SET status = 'evaluated', evaluation = ?, score = ?, max_score = ? WHERE id = ?").run(JSON.stringify(ev), ev.questions.reduce((t, x) => t + x.marks_awarded, 0), questions.reduce((t, x) => t + x.marks, 0), atts.find((a) => a.student_name.startsWith(k)).id);
    }
    db.close(); if (publish) ok((await call("POST", `/tests/${id}/publish`, T, { publish: true, practice: false })).status === 200, `${title} published`); return { id, paper: paper.id };
  };
  const one = await makeTest("Unit test 1", [q("q1", "Circles", "What is the angle between a tangent and the radius?", mcq), q("q2", "circle ", "A wave has frequency 170 Hz and speed 340 m/s. Find its wavelength in metres.", num),
    q("q3", "Circles", "Prove that tangents from an outside point are equal. Use the figure."), q("q4", "Algebra", "Solve $x^2 = 9$."), q("q5", "Algebra", "Factorise x² − 4."), q("q6", "Probability", "Find P(head).")],
    { Riya: { q1: [0, "concept", "Mixed up tangent and chord"], q2: [2, "careless"], q3: [1, "concept", "Wrong theorem used"], q6: [0] }, Arun: {} }, true);
  const two = await makeTest("Secret test", [q("s1", "Circles", "Secret question about arcs"), q("s2", "Circles", "Prove that tangents from an outside point are  equal. use the figure.")], { Riya: { s1: [0] } }, false);
  await makeTest("Missed test", [q("m1", "Circles", "Question from a test Riya missed")], { Arun: { m1: [1] } }, true);
  const report = async (tok, i = 0) => (await call("GET", `/analytics/student/${made[i].id}`, tok)).data.profile;
  let p = await report(riya); const topic = (n) => p.topics.find((t) => t.topic.trim().toLowerCase().startsWith(n));
  ok(p.topics.filter((t) => /circle/i.test(t.topic)).length === 1 && topic("circle").questions === 3, "the same topic spelled two ways is one topic");
  ok(topic("circle").got === 3 && topic("circle").pct === 25 && topic("circle").level === "weak" && topic("algebra").level === "strong", "levels come from the marks");
  ok(topic("prob").level === "unknown", "one question isn't enough to call a topic weak");
  ok(p.topics[0] === topic("circle") && topic("circle").mistake === "concept" && topic("circle").note === "Mixed up tangent and chord", "weakest first, with the main mistake");
  ok(!JSON.stringify(p).includes("Secret") && p.unpublished_tests === 0, "a student sees nothing of an unpublished test");
  ok(topic("circle").practice.available === 2, "a question that is also in an unpublished test can't be practised");
  const staff = await report(T); ok(staff.unpublished_tests === 1 && staff.topics.find((t) => /circle/i.test(t.topic)).questions === 4, "teachers see every marked test, and how many the student can't see");
  ok((await call("GET", `/analytics/student/${made[0].id}`, arun)).status === 403, "another student can't open this profile");
  const key = topic("circle").key, get = (tok = riya, k = key) => call("GET", `/my/topics/practice?topic=${encodeURIComponent(k)}`, tok);
  let set = await get(); ok(set.data.questions.length === 2 && set.data.questions[0].text.includes("tangent"), "the most marks lost come first");
  ok(!/solution|correct|answer/i.test(JSON.stringify(set.data)), "no answers are sent with the questions");
  ok(!JSON.stringify(set.data).includes("Riya missed"), "a test the student didn't sit isn't used");
  ok((await get(T)).status === 403 && (await get(riya, "maths|nothing")).status === 404, "only students practise, and only real topics");
  const [a, b] = set.data.questions.map((x) => x.id), ans = (body, tok = riya) => call("POST", "/my/topics/answer", tok, body);
  ok((await call("GET", `/my/topics/solution?id=${a}`, riya)).status === 400, "no solution before a checked question is answered");
  ok((await ans({ id: a, answer: 7 })).status === 400 && (await ans({ id: a, answer: 1.5 })).status === 400 && (await ans({ id: a })).status === 400 && (await ans({ id: a, got_it: true })).status === 400, "a bad or missing answer is refused");
  for (const id of [`${two.id}:s1`, `${one.id}:q3`, `${one.id}:zz`, "x"]) ok((await ans({ id, got_it: true })).status === 404 && (await call("GET", `/my/topics/solution?id=${id}`, riya)).status === 404, `${id.split(":")[1] ?? id}: hidden or unknown questions can't be opened by their id`);
  let r = await ans({ id: a, answer: 0 }); ok(r.data.correct === false && r.data.answer === 2 && r.data.solution === "Worked solution of q1", "a wrong answer shows the right one and the solution");
  r = await ans({ id: b, answer: 2.01 }); ok(r.data.correct === true, "a number within 1% is right"); ok((await ans({ id: b, answer: 2.1 })).data.correct === false && (await ans({ id: b, answer: 2 })).data.correct === true, "the latest try counts");
  p = await report(riya); ok(topic("circle").practice.tried === 2 && topic("circle").practice.right === 1 && topic("circle").pct === 25, "practice is counted on its own and doesn't change test marks");
  ok((await get()).data.questions[0].id === a, "the one still wrong comes first next time"); ok((await report(arun, 1)).topics.every((t) => t.practice.tried === 0), "one student's practice doesn't show on another's profile");
  await call("POST", `/tests/${two.id}/publish`, T, { publish: true, practice: false }); p = await report(riya);
  ok(topic("circle").practice.available === 4 && topic("circle").questions === 4, "after publishing, those questions open up, each once");
  await call("POST", `/tests/${one.id}/publish`, T, { publish: false }); ok(!(await report(riya)).topics.some((t) => /algebra/i.test(t.topic)) && (await ans({ id: a, answer: 2 })).status === 404, "unpublishing hides them again");
  await call("POST", `/tests/${one.id}/publish`, T, { publish: true, practice: false });

  // ---- On screen
  browser = await chromium.launch(); const errors = [];
  const open = async (tok, url, width) => { const c = await browser.newContext({ viewport: { width, height: 850 }, deviceScaleFactor: 2 }), pg = await c.newPage(); pg.setDefaultTimeout(8000); pg.on("pageerror", (e) => errors.push(e.message)); await pg.goto(`${BASE}/login`); await pg.evaluate((t) => localStorage.setItem("vedavidya_token", t), tok); await pg.goto(BASE + url); return pg; };
  const shot = async (pg, n) => { if (SHOTS) { fs.mkdirSync(SHOTS, { recursive: true }); await pg.screenshot({ path: path.join(SHOTS, `${n}.png`), fullPage: true }); } };
  const fits = (pg) => pg.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1);
  const s = await open(riya, "/app/my/report", 390); await s.getByText("What to practise").waitFor();
  const card = s.locator('[data-topic^="ircle" i], [data-topic^="circle" i]'); ok(/Needs practice/.test(await card.innerText()) && /Concept not clear/.test(await card.innerText()), "the profile names the weak topic and the main mistake");
  ok(/Not enough data yet/.test(await s.locator('[data-topic="Probability"]').innerText()), "a topic with one question says there isn't enough data"); ok(await fits(s), "the profile fits a phone");
  await card.locator("summary").click(); await shot(s, "student-profile"); await card.getByRole("link", { name: /Practise/ }).click(); await s.getByText("1 of 4").waitFor();
  let written = 0, checkedN = 0; for (let i = 0; i < 4; i++) {
    const show = s.getByRole("button", { name: "Show solution" }), check = s.getByRole("button", { name: "Check answer" }); await show.or(check).waitFor();
    if (await show.isVisible()) { written++; await show.click(); await s.getByText("Worked solution of").waitFor(); if (written === 1) await shot(s, "practice-written"); await s.getByRole("button", { name: "I got it right" }).click(); }
    else { checkedN++; ok(await check.isDisabled(), "can't check before answering"); const box = s.getByLabel(/Your answer/); if (await box.isVisible()) await box.fill("2"); else await s.locator(".cbt-opt").nth(2).click(); await check.click(); await s.getByText("Correct!").waitFor(); if (checkedN === 1) await shot(s, "practice-checked"); }
    ok(await fits(s), "the question fits a phone"); await s.getByRole("button", { name: /Next question|See my result/ }).click();
  }
  await s.getByRole("heading", { name: "Practice complete" }).waitFor(); ok(await s.getByText("4/4").isVisible() && written === 2 && checkedN === 2, "the result counts every question");
  await s.getByRole("link", { name: "Back to my profile" }).click(); await s.getByText(/Practised 4 of 4/).waitFor(); ok(/4 right/.test(await card.innerText()), "the profile shows the practice");
  const t = await open(T, `/app/students/${made[0].id}`, 1200); await t.getByText("What to practise").waitFor(); const tc = t.locator('[data-topic^="circle" i]');
  ok(/2 checked by the student/.test(await tc.innerText()) && !(await tc.getByRole("link").count()), "the teacher sees the practice, and which answers the student checked"); await tc.locator("summary").click(); ok(await tc.getByText("Right in practice").count() === 4, "each question shows how practice went"); await shot(t, "teacher-view");
  ok(!errors.length, `no page errors ${errors.join("; ")}`);
  ok((await call("DELETE", `/tests/${two.id}`, T)).status === 200, "a test with practice on it can still be deleted");
} catch (e) { fail++; console.log("  ✗ stopped:", e.stack); }
finally { await browser?.close(); server.kill("SIGKILL"); fs.rmSync(DATA, { recursive: true, force: true }); }
console.log(fail ? `✗ ${fail} student profile checks failed, ${pass} passed` : `✓ ${pass} student profile checks passed`); process.exit(fail ? 1 : 0);
