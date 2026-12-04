// Browser-level tests for the dashboard page (ai_dashboard/static/).
// Run: npm install && npm test
//
// Guards navigation races that once left a window blank or stuck on
// "Loading…": a skipped request whose stale response was discarded, and a
// Back that waited for a popstate Telegram's WebView never fired.
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const { JSDOM, VirtualConsole } = require("jsdom");

const STATIC = path.join(__dirname, "../../ai_dashboard/static");
const TEST_TIMEOUT_MS = 400;

// The page with its scripts inlined, as jsdom does not fetch /static/ files.
function pageSource() {
  return fs
    .readFileSync(path.join(STATIC, "index.html"), "utf8")
    .replace('<script src="/static/vendor/telegram-web-app.js"></script>', "")
    .replace('<link rel="stylesheet" href="/static/styles.css">', "")
    .replace(/<script src="\/static\/(.+?)"><\/script>/g, (_tag, file) => {
      const code = fs.readFileSync(path.join(STATIC, file), "utf8")
        .replace("const FETCH_TIMEOUT_MS = 15000;", `const FETCH_TIMEOUT_MS = ${TEST_TIMEOUT_MS};`);
      return `<script>${code}</script>`;
    });
}
const PAGE = pageSource();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const LAUNCHER = {
  resources: { hostname: "vps", cpus: 1, load: [0.1, 0.1, 0.1],
    memory: { total: 1e9, available: 5e8 }, disk: { total: 2e10, used: 1e10, free: 1e10 }, uptime_seconds: 3600 },
  services: [{ unit: "ai-pm-agent", load_state: "loaded", state: "active", restarts: 0, errors_last_hour: 0 }],
  agents: [
    { name: "coding", label: "Coding agent", path: "coding", service: "active", problem: null, detail: "idle" },
    { name: "pm", label: "PM agent", path: "pm", service: "active", problem: null, detail: "cc · 1 open" },
    { name: "ops", label: "Ops agent", path: "ops", service: "active", problem: null, detail: "Server health, logs and updates" },
  ],
  problems: [],
};
const CODING = { agent: "coding", service: "active", problem: null, age_seconds: 1, snapshot: {
  format: 1, running: null, queue: [], pending_plan: null, pending_branch: null, awaiting_bugfix_answer: false,
  planning_agent: "codex", implementation_agent: "codex", verbosity: "concise", last_execution: null,
  project: { name: "repo", repository: "owner/repo", branch: "main" }, version: "v", core: "core: v1.1" } };
const PM = { agent: "pm", service: "active", problem: null, age_seconds: 2, snapshot: {
  format: 1, active_project: "cc", todos: { project: "cc", open: ["release apk"], open_count: 1, done: 0 },
  projects: [{ name: "cc", open: 1, done: 0 }], rules: [], version: "v", core: "core: v1.1" } };

const REPORT = {
  ok: true,
  reclaimable_bytes: 2.1 * 1024 ** 3,
  categories: [
    { id: "packages", label: "Unused packages and apt cache", bytes: 600 * 1024 ** 2, detail: "4 unused packages, apt cache 210 MB" },
    { id: "journal", label: "Old system logs", bytes: 1.0 * 1024 ** 3, detail: "journal 1.2 GB; keeps last 7d, at most 200M" },
    { id: "snaps", label: "Old snap revisions", bytes: 400 * 1024 ** 2, detail: "2 disabled revisions" },
    { id: "caches", label: "pip and npm caches", bytes: 100 * 1024 ** 2, detail: "/root/.cache/pip, /root/.npm/_cacache" },
  ],
  largest: [{ path: "/root/.codex", bytes: 2.4 * 1024 ** 3 }, { path: "/var/log", bytes: 1.3 * 1024 ** 3 }],
};
const SERVICE_CONTROL = { ok: true, services: [
  { unit: "ai-coding-agent", state: "active", up_seconds: 3600 },
  { unit: "ai-pm-agent", state: "failed", up_seconds: null },
  { unit: "ai-dashboard", state: "active", up_seconds: 120 },
] };
const OPS = { ...LAUNCHER, service_control: SERVICE_CONTROL,
  cleanup: { report: REPORT, report_at: 1, running: false, last_run: null } };
const LOGS = {
  ok: true, unit: "ai-coding-agent", errors_only: false,
  units: ["ai-coding-agent", "ai-pm-agent", "ai-ops-agent"],
  lines: ["2026-10-07T00:00:01+0300 vps python[1]: started", "2026-10-07T00:00:02+0300 vps python[1]: idle"],
};
const DATA = { launcher: LAUNCHER, ops: OPS, coding: CODING, pm: PM };

// A request that never answers until the page aborts it.
function hang(signal) {
  return new Promise((_resolve, reject) => {
    signal.addEventListener("abort", () => reject(new Error("aborted")));
  });
}

// options.latencyMs: server delay; options.respond(window, signal): custom
// answer; options.hasPopstate: false mimics a WebView that never fires it.
async function openPage(url, options = {}) {
  const { latencyMs = 150, respond = null, hasPopstate = true } = options;
  const back = { handler: null, visible: false };
  const errors = [];
  const posts = [];
  const logRequests = [];
  const bodies = [];
  const virtualConsole = new VirtualConsole();
  virtualConsole.on("jsdomError", (error) => errors.push(error.message));
  const dom = new JSDOM(PAGE, {
    url: "https://dashboard.test" + url, runScripts: "dangerously", pretendToBeVisual: true,
    virtualConsole,
    beforeParse(window) {
      window.Telegram = { WebApp: { initData: "signed", ready() {}, expand() {}, openLink() {},
        BackButton: { show() { back.visible = true; }, hide() { back.visible = false; },
                      onClick(handler) { back.handler = handler; } } } };
      window.fetch = async (api, init) => {
        const name = api.split("/").pop();
        if (init && init.method === "POST") {
          posts.push(api);
          bodies.push(init.body ? JSON.parse(init.body) : null);
          if (options.onPost) return options.onPost(api, init);
          return { ok: true, status: 202, json: async () => ({ started: true }) };
        }
        if (name.startsWith("logs?")) {
          logRequests.push(name);
          const answer = options.logs ? options.logs(name) : LOGS;
          return { ok: true, status: 200, json: async () => answer };
        }
        if (respond) return respond(name, init.signal);
        await sleep(latencyMs);  // a slow 1-CPU server
        return { ok: true, status: 200, json: async () => DATA[name] };
      };
      window.setInterval = () => 0;  // no timer: navigation alone must render
      if (!hasPopstate) window.history.back = () => {};
    },
  });
  const doc = dom.window.document;
  return {
    dom, back, errors,
    state: () => ({
      path: dom.window.location.pathname,
      title: doc.getElementById("title").textContent,
      cards: doc.querySelectorAll("main section").length,
      backVisible: back.visible,
    }),
    text: (id) => doc.getElementById(id).textContent,
    tapAgent: (index) => doc.querySelectorAll(".nav-row")[index].click(),
    doc, posts, bodies, logRequests,
  };
}

test("Back pressed before the window loads still renders the launcher", async () => {
  const page = await openPage("/");
  await sleep(250);
  page.tapAgent(1);
  await sleep(50);
  page.back.handler();
  await sleep(600);
  assert.deepStrictEqual(page.state(), { path: "/", title: "AI Agents", cards: 2, backVisible: false });
  assert.deepStrictEqual(page.errors, []);
});

test("navigating while a timer refresh is in flight renders the new window", async () => {
  const page = await openPage("/");
  await sleep(250);
  page.dom.window.eval("refresh()");
  await sleep(30);
  page.tapAgent(1);
  await sleep(600);
  assert.deepStrictEqual(page.state(), { path: "/pm", title: "PM agent", cards: 4, backVisible: true });
});

test("rapid round trips keep history bounded and end rendered", async () => {
  const page = await openPage("/");
  await sleep(250);
  for (let i = 0; i < 3; i++) {
    // Faster than rows can render, so call what a row tap calls.
    page.dom.window.eval("navigate('/pm')");
    await sleep(40);
    page.back.handler();
    await sleep(40);
  }
  await sleep(600);
  assert.strictEqual(page.state().cards, 2);
  assert.strictEqual(page.state().path, "/");
  assert.ok(page.dom.window.history.length <= 2, `history grew to ${page.dom.window.history.length}`);
});

test("window opened from its bot shows Back and returns to the launcher", async () => {
  const page = await openPage("/pm");
  assert.strictEqual(page.state().title, "PM agent");  // immediately, while loading
  await sleep(300);
  assert.deepStrictEqual(page.state(), { path: "/pm", title: "PM agent", cards: 4, backVisible: true });
  page.back.handler();
  await sleep(300);
  assert.deepStrictEqual(page.state(), { path: "/", title: "AI Agents", cards: 2, backVisible: false });
  assert.strictEqual(page.dom.window.history.length, 1);
});

test("Back from the coding window renders the launcher again", async () => {
  const page = await openPage("/#tgWebAppData=signed");
  await sleep(250);
  page.tapAgent(0);
  await sleep(250);
  assert.deepStrictEqual(page.state(), { path: "/coding", title: "Coding agent", cards: 7, backVisible: true });
  assert.match(page.text("subtitle"), /^project: repo · /);
  page.back.handler();
  await sleep(250);
  assert.deepStrictEqual(page.state(), { path: "/", title: "AI Agents", cards: 2, backVisible: false });
  assert.ok(page.dom.window.history.length <= 2, `history grew to ${page.dom.window.history.length}`);
  assert.deepStrictEqual(page.errors, []);
});

test("a stale request for the same window does not block its reload", async () => {
  const page = await openPage("/");
  await sleep(250);
  page.dom.window.eval("refresh()");  // timer refresh of the launcher
  await sleep(30);
  page.dom.window.eval("show()");  // the launcher is shown again meanwhile
  await sleep(400);
  assert.deepStrictEqual(page.state(), { path: "/", title: "AI Agents", cards: 2, backVisible: false });
});

test("Back renders the launcher even if the WebView never fires popstate", async () => {
  const page = await openPage("/", { hasPopstate: false });
  await sleep(250);
  page.tapAgent(0);
  await sleep(250);
  page.back.handler();
  await sleep(700);
  assert.deepStrictEqual(page.state(), { path: "/", title: "AI Agents", cards: 2, backVisible: false });
  assert.ok(page.dom.window.history.length <= 2, `history grew to ${page.dom.window.history.length}`);
});

test("a request that never answers ends in a visible error", async () => {
  const page = await openPage("/", { respond: (_name, signal) => hang(signal) });
  await sleep(TEST_TIMEOUT_MS + 200);
  assert.match(page.text("alert"), /no answer within/);
  assert.strictEqual(page.doc.getElementById("alert").hidden, false);
  assert.match(page.text("updated"), /^Update failed/);
  assert.doesNotMatch(page.text("view"), /Loading/);
});

test("a server error shows the server's message", async () => {
  const page = await openPage("/", {
    respond: async () => ({ ok: false, status: 403, json: async () => ({ error: "not the owner" }) }),
  });
  await sleep(100);
  assert.match(page.text("alert"), /not the owner/);
});

test("navigating away cancels the previous request", async () => {
  const signals = [];
  const page = await openPage("/", {
    respond: (name, signal) => {
      signals.push(signal);
      if (name === "launcher") return hang(signal);
      return { ok: true, status: 200, json: async () => DATA[name] };
    },
  });
  await sleep(50);
  page.dom.window.eval("navigate('/pm')");
  await sleep(100);
  assert.strictEqual(signals[0].aborted, true);
  assert.deepStrictEqual(page.state(), { path: "/pm", title: "PM agent", cards: 4, backVisible: true });
});

test("agent rows are links and every status dot has text", async () => {
  const page = await openPage("/");
  await sleep(250);
  const rows = [...page.doc.querySelectorAll(".nav-row")];
  assert.deepStrictEqual(rows.map((a) => [a.tagName, a.getAttribute("href")]),
                         [["A", "/coding"], ["A", "/pm"], ["A", "/ops"], ["A", "/tokens"]]);
  assert.strictEqual(page.text("status-label"), "OK");
  assert.strictEqual(page.doc.querySelectorAll("[style]").length, 0);
});

test("overview opens Ops details without a duplicate Services card", async () => {
  const page = await openPage("/", { latencyMs: 10 });
  await sleep(60);
  assert.ok(![...page.doc.querySelectorAll("h2")].some((node) => node.textContent === "Services"));
  page.tapAgent(2);
  await sleep(60);
  assert.strictEqual(page.state().path, "/ops");
  assert.strictEqual(page.state().title, "Ops agent");
  assert.strictEqual(page.state().backVisible, true);
  assert.deepStrictEqual(page.errors, []);
});

// Overview data with a problem, uptimes, and a disk trend.
const WITH_PROBLEM = {
  ...LAUNCHER,
  resources: { ...LAUNCHER.resources,
    disk: { ...LAUNCHER.resources.disk, trend: { bytes_per_day: 0.56 * 1024 ** 3, days_until_full: 15.5 } } },
  agents: LAUNCHER.agents.map((agent) => ({ ...agent, up_seconds: 3 * 3600 + 120 })),
  problems: [{ severity: "warning", text: "Disk grows 0.6 GB/day: full in ~16 days" }],
};
const answer = (body) => async (name) => ({
  ok: true,
  status: 200,
  json: async () =>
    name === "launcher" ? body : name === "ops" ? { ...body, cleanup: OPS.cleanup } : DATA[name],
});
const cardTitles = (page) => [...page.doc.querySelectorAll("main h2")].map((node) => node.textContent);

test("Ops window shows its own cards, never the agent list", async () => {
  const overview = await openPage("/", { respond: answer(WITH_PROBLEM) });
  await sleep(60);
  assert.deepStrictEqual(cardTitles(overview), ["Needs attention", "Agents", "Server resources"]);

  const ops = await openPage("/ops", { respond: answer(WITH_PROBLEM) });
  await sleep(60);
  assert.deepStrictEqual(cardTitles(ops), ["Needs attention", "Operations", "Services", "Deployments", "Disk usage", "Updates", "AI tools", "Security", "Connected clients", "Backups", "Server resources", "Logs"]);
  assert.match(ops.doc.querySelector("main").textContent, /Up3h 2m/);

  const calm = await openPage("/ops", { respond: answer({ ...WITH_PROBLEM, problems: [] }) });
  await sleep(60);
  assert.deepStrictEqual(cardTitles(calm), ["Operations", "Services", "Deployments", "Disk usage", "Updates", "AI tools", "Security", "Connected clients", "Backups", "Server resources", "Logs"]);
});

test("agent rows show uptime and the overview shows the disk trend", async () => {
  const page = await openPage("/", { respond: answer(WITH_PROBLEM) });
  await sleep(60);
  const text = page.doc.querySelector("main").textContent;
  assert.match(text, /up 3h 2m/);
  assert.match(text, /full in ~16 days/);

  const fresh = await openPage("/", { latencyMs: 10 });
  await sleep(60);
  assert.match(fresh.doc.querySelector("main").textContent, /after a few hours of readings/);
});

test("coding limits render quota windows, resets and missing provider readings", async () => {
  const page = await openPage("/coding", { latencyMs: 10 });
  await sleep(60);
  const limits = {
    codex: { status: "ok", checked_at: Date.now() / 1000, windows: [
      { bucket: "codex", remaining_percent: 0, window_minutes: 300, resets_at: 1800000000 },
      { bucket: "codex", remaining_percent: 72, window_minutes: 10080, resets_at: 1800100000 },
    ] },
    claude: { status: "not_configured", message: "Claude API key is not configured", windows: [] },
  };
  page.dom.window.eval(`document.getElementById("view").replaceChildren(limitsCard(${JSON.stringify(limits)}))`);
  assert.match(page.text("view"), /5-hour/);
  assert.match(page.text("view"), /Weekly/);
  assert.match(page.text("view"), /0% remaining/);
  assert.match(page.text("view"), /72% remaining/);
  assert.match(page.text("view"), /Resets/);
  assert.match(page.text("view"), /not configured/);
  assert.strictEqual(page.doc.querySelectorAll("progress")[0].value, 0);
  page.dom.window.eval('document.getElementById("view").replaceChildren(limitsCard(null))');
  assert.match(page.text("view"), /Waiting for a limits reading/);
  assert.deepStrictEqual(page.errors, []);
});

test("Claude Code subscription windows stay separate from Claude API limits", async () => {
  const page = await openPage("/coding", { latencyMs: 10 });
  await sleep(60);
  const limits = {
    claude_code: { status: "ok", checked_at: Date.now() / 1000 - 7200, windows: [
      { bucket: "Claude Code", window_minutes: 300, remaining_percent: 0, resets_at: 1800000000 },
      { bucket: "Claude Code", window_minutes: 10080, remaining_percent: 65, resets_at: 1800100000 },
    ] },
    claude: { status: "not_configured", message: "Claude API key is not configured", windows: [] },
  };
  page.dom.window.eval(`document.getElementById("view").replaceChildren(limitsCard(${JSON.stringify(limits)}))`);
  assert.match(page.text("view"), /Claude Code · 5-hour/);
  assert.match(page.text("view"), /Claude Code · Weekly/);
  assert.match(page.text("view"), /0% remaining/);
  assert.match(page.text("view"), /65% remaining/);
  assert.match(page.text("view"), /last known reading/);
  assert.match(page.text("view"), /Claude API/);
  assert.deepStrictEqual(page.errors, []);
});

// ---------------------------------------------------------------- disk cleanup

const opsWith = (cleanup) => async (name) => ({
  ok: true, status: 200,
  json: async () => (name === "ops" ? { ...OPS, cleanup: { ...OPS.cleanup, ...cleanup } } : DATA[name]),
});
const cleanupButton = (page) => [...page.doc.querySelectorAll("main section")]
  .find((node) => node.querySelector("h2")?.textContent === "Disk usage")
  ?.querySelector("button.action-button") || null;
const confirmWith = (page, answer) => {
  const asked = [];
  page.dom.window.Telegram.WebApp.showConfirm = (message, callback) => { asked.push(message); callback(answer); };
  return asked;
};

test("Ops window lists what fills the disk and offers a cleanup", async () => {
  const page = await openPage("/ops", { latencyMs: 10 });
  await sleep(60);
  const text = page.doc.querySelector("main").textContent;
  for (const expected of ["Disk usage", "Old system logs", "1.0 GB", "Largest directories", "/root/.codex"]) {
    assert.ok(text.includes(expected), `missing: ${expected}`);
  }
  const button = cleanupButton(page);
  assert.strictEqual(button.tagName, "BUTTON");
  assert.match(button.textContent, /Clean up · frees ~2\.1 GB/);
  assert.strictEqual(button.disabled, false);
});

test("cleanup starts only after the user confirms, and only once", async () => {
  const page = await openPage("/ops", { latencyMs: 10 });
  await sleep(60);
  const asked = confirmWith(page, true);
  const button = cleanupButton(page);
  button.click();
  button.click();  // double tap
  await sleep(60);
  assert.strictEqual(asked.length, 1);
  assert.match(asked[0], /Free about 2\.1 GB\?/);
  assert.deepStrictEqual(page.posts, ["/api/ops/cleanup"]);
});

test("declining the confirmation sends nothing", async () => {
  const page = await openPage("/ops", { latencyMs: 10 });
  await sleep(60);
  confirmWith(page, false);
  cleanupButton(page).click();
  await sleep(60);
  assert.deepStrictEqual(page.posts, []);
  assert.strictEqual(cleanupButton(page).disabled, false);
});

test("a refused start is shown and the button comes back", async () => {
  const page = await openPage("/ops", {
    latencyMs: 10,
    onPost: async () => ({ ok: false, status: 409, json: async () => ({ error: "a cleanup is already running" }) }),
  });
  await sleep(60);
  confirmWith(page, true);
  cleanupButton(page).click();
  await sleep(60);
  assert.match(page.text("alert"), /Cleanup did not start: a cleanup is already running/);
  assert.strictEqual(cleanupButton(page).disabled, false);
});

test("while cleaning, and with nothing to clean, the button is disabled", async () => {
  const running = await openPage("/ops", { respond: opsWith({ running: true }) });
  await sleep(60);
  assert.strictEqual(cleanupButton(running).textContent, "Cleaning up…");
  assert.strictEqual(cleanupButton(running).disabled, true);

  const empty = await openPage("/ops", { respond: opsWith({ report: { ...REPORT, reclaimable_bytes: 0 } }) });
  await sleep(60);
  assert.strictEqual(cleanupButton(empty).textContent, "Nothing to clean up");
  assert.strictEqual(cleanupButton(empty).disabled, true);
});

test("the last cleanup and its failures are reported", async () => {
  const lastRun = {
    ok: false, freed_bytes: 1.5 * 1024 ** 3, finished_at: Date.now() / 1000 - 120, triggered_by: "ops",
    steps: [{ label: "Old snap revisions", ok: false, message: "snap: not installed" }],
  };
  const page = await openPage("/ops", { respond: opsWith({ last_run: lastRun }) });
  await sleep(60);
  const text = page.doc.querySelector("main").textContent;
  assert.match(text, /freed 1\.5 GB · 2m ago/);
  assert.match(text, /Old snap revisions failed: snap: not installed/);
});

test("a missing ai-cleanup is explained instead of a broken button", async () => {
  const page = await openPage("/ops", {
    respond: opsWith({ report: { ok: false, error: "ai-cleanup is not installed on this server" } }),
  });
  await sleep(60);
  assert.match(page.doc.querySelector("main").textContent, /ai-cleanup is not installed/);
  assert.strictEqual(cleanupButton(page), null);
});

test("page scripts never define the same top-level function twice", () => {
  // The scripts share one global namespace: a later file's function silently
  // replaces an earlier one with the same name (ops.js lastRunRows was once
  // overwritten by coding.js and the Ops window failed to render).
  const dir = path.join(__dirname, "../../ai_dashboard/static/js");
  const files = [...fs.readdirSync(dir).filter((f) => f.endsWith(".js")).map((f) => path.join(dir, f)),
    ...fs.readdirSync(path.join(dir, "views")).map((f) => path.join(dir, "views", f))];
  const seen = new Map();
  const duplicates = [];
  for (const file of files) {
    for (const match of fs.readFileSync(file, "utf8").matchAll(/^(?:async )?function (\w+)/gm)) {
      const name = match[1];
      if (seen.has(name)) duplicates.push(`${name}: ${seen.get(name)} and ${path.basename(file)}`);
      seen.set(name, path.basename(file));
    }
  }
  assert.deepStrictEqual(duplicates, []);
});


// PM tasks: new bridge workspace, while legacy snapshots remain supported.
const TASKS = {
  project: "app", active_project: "app", revision: "r1",
  projects: [{ name: "app", open: 2, done: 1 }, { name: "other", open: 0, done: 0 }],
  items: [
    { id: "a".repeat(32), text: "High priority task", priority: "high", status: "blocked" },
    { id: "b".repeat(32), text: "Normal task", priority: "normal", status: "open" },
    { id: "c".repeat(32), text: "Completed task", priority: "low", status: "done" },
  ],
};
const editablePM = async () => ({ ok: true, status: 200, json: async () => ({ ...PM, editing: { ok: true, workspace: TASKS } }) });
const fieldSelect = (page, text) => [...page.doc.querySelectorAll("label")].find(l => l.querySelector("span").textContent === text).querySelector("select");
const selectValue = (page, select, value) => { select.value = value; select.dispatchEvent(new page.dom.window.Event("change", { bubbles: true })); };
const buttonNamed = (page, text) => [...page.doc.querySelectorAll("button")].find(b => b.textContent === text);

test("PM workspace shows priority, status and completed filters", async () => {
  const page = await openPage("/pm", { respond: editablePM });
  await sleep(70);
  assert.strictEqual(page.doc.querySelectorAll(".pm-task").length, 2);
  assert.match(page.text("view"), /High priority task\?Blocked/);
  buttonNamed(page, "Done 1").click();
  assert.strictEqual(page.doc.querySelectorAll(".pm-task").length, 1);
  assert.match(page.text("view"), /Completed task/);
  assert.deepStrictEqual(page.errors, []);
});

test("PM edits include stable identity, project and revision", async () => {
  let payload;
  const page = await openPage("/pm", { respond: editablePM, onPost: async (_api, init) => {
    payload = JSON.parse(init.body);
    return { ok: true, status: 200, json: async () => ({ ok: true, workspace: TASKS }) };
  } });
  await sleep(70);
  buttonNamed(page, "High priority task").click();
  selectValue(page, fieldSelect(page, "Priority"), "low");
  selectValue(page, fieldSelect(page, "Status"), "in_progress");
  page.doc.querySelector("form").dispatchEvent(new page.dom.window.Event("submit", { bubbles: true, cancelable: true }));
  await sleep(30);
  assert.deepStrictEqual(payload, { action: "update", id: "a".repeat(32), project: "app", revision: "r1", text: "High priority task", priority: "low", status: "in_progress" });
});

test("PM editor survives heartbeat without losing input or focus", async () => {
  const page = await openPage("/pm", { respond: editablePM });
  await sleep(70);
  buttonNamed(page, "Normal task").click();
  const text = page.doc.querySelector("textarea");
  text.value = "Unfinished draft";
  text.dispatchEvent(new page.dom.window.Event("input", { bubbles: true }));
  text.focus();
  await page.dom.window.eval("refresh()");
  assert.strictEqual(page.doc.querySelector("textarea"), text);
  assert.strictEqual(text.value, "Unfinished draft");
  assert.strictEqual(page.doc.activeElement, text);
});

test("PM deletion requires confirmation", async () => {
  const page = await openPage("/pm", { respond: editablePM });
  await sleep(70);
  buttonNamed(page, "Normal task").click();
  confirmWith(page, false);
  buttonNamed(page, "Delete todo").click();
  await sleep(20);
  assert.deepStrictEqual(page.posts, []);
});

test("PM stale edit preserves draft and shows conflict", async () => {
  const page = await openPage("/pm", { respond: editablePM, onPost: async () => ({ ok: false, status: 409, json: async () => ({ error: "List changed; refresh first" }) }) });
  await sleep(70);
  buttonNamed(page, "Normal task").click();
  const text = page.doc.querySelector("textarea"); text.value = "Keep this draft";
  text.dispatchEvent(new page.dom.window.Event("input", { bubbles: true }));
  page.doc.querySelector("form").dispatchEvent(new page.dom.window.Event("submit", { bubbles: true, cancelable: true }));
  await sleep(30);
  assert.match(page.text("view"), /List changed/);
  assert.strictEqual(page.doc.querySelector("textarea").value, "Keep this draft");
});

test("PM project changes use the PM selection action", async () => {
  let payload;
  const page = await openPage("/pm", { respond: editablePM, onPost: async (_api, init) => {
    payload = JSON.parse(init.body);
    return { ok: true, status: 200, json: async () => ({ workspace: { ...TASKS, project: "other" } }) };
  } });
  await sleep(70);
  selectValue(page, fieldSelect(page, "Active todo project"), "other");
  await sleep(30);
  assert.deepStrictEqual(payload, { action: "select", project: "other" });
});

test("PM search and filters preserve matching task identity", async () => {
  const page = await openPage("/pm", { respond: editablePM });
  await sleep(70);
  const search = page.doc.querySelector('input[type="search"]');
  search.value = "Normal"; search.dispatchEvent(new page.dom.window.Event("input", { bubbles: true }));
  assert.strictEqual(page.doc.querySelectorAll(".pm-task").length, 1);
  assert.match(page.doc.querySelector(".pm-task").textContent, /Normal task/);
});

test("PM add generates an identity and sends one request while busy", async () => {
  let resolvePost, payload;
  const page = await openPage("/pm", { respond: editablePM, onPost: async (_api, init) => {
    payload = JSON.parse(init.body);
    return new Promise(resolve => { resolvePost = resolve; });
  } });
  await sleep(70);
  buttonNamed(page, "Add with details").click();
  const text = page.doc.querySelector("textarea"); text.value = "New todo";
  text.dispatchEvent(new page.dom.window.Event("input", { bubbles: true }));
  const form = page.doc.querySelector("form");
  form.dispatchEvent(new page.dom.window.Event("submit", { bubbles: true, cancelable: true }));
  form.dispatchEvent(new page.dom.window.Event("submit", { bubbles: true, cancelable: true }));
  await sleep(20);
  assert.strictEqual(page.posts.length, 1);
  assert.match(payload.id, /^[a-f0-9]{32}$/);
  assert.strictEqual(payload.action, "add");
  assert.strictEqual(payload.text, "New todo");
  resolvePost({ ok: true, status: 200, json: async () => ({ workspace: TASKS, warning: "Saved locally; GitHub sync failed" }) });
  await sleep(20);
  assert.match(page.text("view"), /Saved locally/);
});

test("PM completion sends task identity rather than sorted list number", async () => {
  let payload;
  const page = await openPage("/pm", { respond: editablePM, onPost: async (_api, init) => {
    payload = JSON.parse(init.body);
    return { ok: true, status: 200, json: async () => ({ workspace: TASKS }) };
  } });
  await sleep(70);
  const checkbox = page.doc.querySelector('.pm-task input[type="checkbox"]');
  checkbox.checked = true; checkbox.dispatchEvent(new page.dom.window.Event("change", { bubbles: true }));
  await sleep(20);
  assert.strictEqual(payload.id, "a".repeat(32));
  assert.strictEqual(payload.status, "done");
});

test("PM new project draft survives heartbeat", async () => {
  const page = await openPage("/pm", { respond: editablePM });
  await sleep(70);
  buttonNamed(page, "New project").click();
  const input = page.doc.querySelector("form input"); input.value = "future-project";
  input.dispatchEvent(new page.dom.window.Event("input", { bubbles: true })); input.focus();
  await page.dom.window.eval("refresh()");
  assert.strictEqual(page.doc.querySelector("form input"), input);
  assert.strictEqual(input.value, "future-project");
});


test("PM select values stay present when Telegram changes its theme", async () => {
  const page = await openPage("/pm", { respond: editablePM });
  await sleep(70);
  for (const theme of ["dark", "light"]) {
    page.dom.window.Telegram.WebApp.colorScheme = theme;
    page.dom.window.eval("applyColorScheme()");
    assert.strictEqual(page.doc.documentElement.dataset.theme, theme);
    for (const label of ["Active todo project", "Priority"]) {
      const select = fieldSelect(page, label);
      assert.ok(select.selectedOptions[0].textContent.trim());
    }
  }
});


test("native Back from a todo editor returns to the list before the dashboard", async () => {
  const page = await openPage("/pm", { respond: editablePM });
  await sleep(70);
  buttonNamed(page, "Normal task").click();
  page.back.handler();
  await sleep(30);
  assert.strictEqual(page.dom.window.location.pathname, "/pm");
  assert.strictEqual(page.doc.querySelector("textarea"), null);
  assert.ok(page.doc.querySelector(".pm-task-list"));
  page.back.handler();
  assert.strictEqual(page.dom.window.location.pathname, "/");
});

test("editor Back to todos and Cancel stay within PM", async () => {
  const page = await openPage("/pm", { respond: editablePM });
  await sleep(70);
  for (const label of ["Back to todos", "Cancel"]) {
    buttonNamed(page, "Normal task").click();
    buttonNamed(page, label).click();
    await sleep(20);
    assert.strictEqual(page.dom.window.location.pathname, "/pm");
    assert.ok(page.doc.querySelector(".pm-task-list"));
  }
});

test("native Back also closes the Add todo and New project subviews", async () => {
  const page = await openPage("/pm", { respond: editablePM });
  await sleep(70);
  for (const label of ["Add with details", "New project"]) {
    buttonNamed(page, label).click();
    page.back.handler();
    await sleep(20);
    assert.strictEqual(page.dom.window.location.pathname, "/pm");
    assert.strictEqual(page.doc.querySelector("form"), null);
  }
});


test("returning from the dashboard opens the TODO list rather than a cached editor", async () => {
  const respond = async name => name === "pm" ? editablePM() : { ok: true, status: 200, json: async () => DATA[name] };
  const page = await openPage("/pm", { respond });
  await sleep(70);
  buttonNamed(page, "Normal task").click();
  page.dom.window.eval('navigate("")');
  await sleep(40);
  page.dom.window.eval('navigate("pm")');
  await sleep(40);
  assert.ok(page.doc.querySelector(".pm-task-list"));
  assert.strictEqual(page.doc.querySelector("textarea"), null);
  assert.deepStrictEqual(page.errors, []);
});


test("PM list shows ten sorted items and expands without changing filters", async () => {
  const extra = Array.from({ length: 11 }, (_, n) => ({ id: String(n).padStart(32, "0"), text: `Extra ${n}`, priority: n === 0 ? "high" : "low", status: "open" }));
  const workspace = { ...TASKS, items: [...TASKS.items, ...extra] };
  const respond = async () => ({ ok: true, status: 200, json: async () => ({ ...PM, editing: { ok: true, workspace } }) });
  const page = await openPage("/pm", { respond });
  await sleep(70);
  assert.strictEqual(page.doc.querySelectorAll(".pm-task").length, 10);
  assert.deepStrictEqual([...page.doc.querySelectorAll(".pm-task-title")].slice(0, 3).map(n => n.textContent), ["High priority task", "Extra 0", "Normal task"]);
  assert.match(page.doc.querySelector(".pm-count").textContent, /13 shown · sorted by priority/);
  buttonNamed(page, "Show all (13)").click();
  assert.strictEqual(page.doc.querySelectorAll(".pm-task").length, 13);
  await page.dom.window.eval("refresh()");
  assert.strictEqual(page.doc.querySelectorAll(".pm-task").length, 13);
  buttonNamed(page, "Show fewer").click();
  assert.strictEqual(page.doc.querySelectorAll(".pm-task").length, 10);
});

// ---------------------------------------------------------------- PM redesign

const quickAdd = (page) => page.doc.querySelector(".pm-quick input");
const pressEnter = (page, input) => input.dispatchEvent(new page.dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));

test("PM quick add saves a normal todo on Enter, once, and keeps the field ready", async () => {
  const bodies = [];
  const page = await openPage("/pm", { respond: editablePM, onPost: async (_api, init) => {
    bodies.push(JSON.parse(init.body));
    return { ok: true, status: 200, json: async () => ({ workspace: TASKS }) };
  } });
  await sleep(70);
  pressEnter(page, quickAdd(page));  // empty: nothing sent
  const input = quickAdd(page);
  input.value = "  buy   milk ";
  input.dispatchEvent(new page.dom.window.Event("input", { bubbles: true }));
  pressEnter(page, input);
  pressEnter(page, input);  // double Enter
  await sleep(40);
  assert.strictEqual(bodies.length, 1);
  assert.match(bodies[0].id, /^[a-f0-9]{32}$/);
  assert.deepStrictEqual({ ...bodies[0], id: "" }, { action: "add", id: "", project: "app", revision: "r1", text: "buy milk", priority: "normal", type: "feature", status: "open" });
  assert.strictEqual(quickAdd(page).value, "");
  assert.strictEqual(page.doc.activeElement, quickAdd(page));
});

test("PM quick add keeps the text when saving fails, and survives a heartbeat", async () => {
  const page = await openPage("/pm", { respond: editablePM, onPost: async () => ({ ok: false, status: 409, json: async () => ({ error: "List changed; refresh first" }) }) });
  await sleep(70);
  const input = quickAdd(page);
  input.value = "keep me";
  input.dispatchEvent(new page.dom.window.Event("input", { bubbles: true }));
  input.focus();
  await page.dom.window.eval("refresh()");
  assert.strictEqual(quickAdd(page), input);
  assert.strictEqual(page.doc.activeElement, input);
  pressEnter(page, input);
  await sleep(40);
  assert.strictEqual(quickAdd(page).value, "keep me");
  assert.match(page.text("view"), /List changed; refresh first/);
});

test("PM switch filters Open / Done / All with counts; rare filters hide behind Filter", async () => {
  const page = await openPage("/pm", { respond: editablePM });
  await sleep(70);
  const pressed = () => [...page.doc.querySelectorAll(".pm-switch-button")].map((b) => [b.textContent, b.getAttribute("aria-pressed")]);
  assert.deepStrictEqual(pressed(), [["Open 2", "true"], ["Done 1", "false"], ["All", "false"]]);
  buttonNamed(page, "All").click();
  assert.strictEqual(page.doc.querySelectorAll(".pm-task").length, 3);
  assert.deepStrictEqual(pressed().map((item) => item[1]), ["false", "false", "true"]);
  const panel = page.doc.querySelector(".pm-filter-panel");
  assert.strictEqual(panel.hidden, true);
  buttonNamed(page, "Filter").click();
  assert.strictEqual(panel.hidden, false);
  assert.strictEqual(buttonNamed(page, "Filter").getAttribute("aria-expanded"), "true");
  selectValue(page, fieldSelect(page, "Priority"), "low");
  assert.deepStrictEqual([...page.doc.querySelectorAll(".pm-task-title")].map((n) => n.textContent), ["Completed task"]);
});

test("PM rows show compact markers and badges for unusual statuses", async () => {
  const page = await openPage("/pm", { respond: editablePM });
  await sleep(70);
  const rows = [...page.doc.querySelectorAll(".pm-task")].map((row) => row.textContent);
  assert.deepStrictEqual(rows, ["High priority task?Blocked", "Normal task?"]);
});

test("PM page puts todos and the side card in one layout; rules and About share a card", async () => {
  const page = await openPage("/pm", { respond: editablePM });
  await sleep(70);
  const layout = page.doc.querySelector("main > .pm-layout");
  assert.strictEqual(layout.children.length, 2);
  assert.strictEqual(layout.children[1].querySelector("h2").textContent, "Rules");
  assert.ok(layout.children[1].querySelector("details.pm-about"));
  assert.ok(buttonNamed(page, "New project") && buttonNamed(page, "Sync"));
  const css = fs.readFileSync(path.join(__dirname, "../../ai_dashboard/static/styles.css"), "utf8");
  assert.match(css, /@media \(min-width: 52rem\) \{ \.pm-layout \{ grid-template-columns: minmax\(0, 1fr\) 17rem;/);
});

const DEPLOYMENT_STATE = { ok: true, targets: [{
  name: "ai-pm-agent", status: "healthy",
  current: { commit: "b".repeat(40), version: "v2" },
  previous: { commit: "a".repeat(40), version: "v1", verified_at: 123 },
}] };
const opsDeployments = (deployments) => async () => ({ ok: true, status: 200,
  json: async () => ({ ...OPS, deployments }),
});

test("deployment status shows verified versions and confirms exact rollback target", async () => {
  const page = await openPage("/ops", { respond: opsDeployments(DEPLOYMENT_STATE) });
  await sleep(50);
  assert.match(page.doc.querySelector("main").textContent, /Currentv2 · bbbbbbb/);
  let answer;
  page.dom.window.Telegram.WebApp.showConfirm = (message, callback) => {
    assert.match(message, /ai-pm-agent to v1 · aaaaaaa\?/);
    answer = callback;
  };
  let payload;
  page.dom.window.fetch = async (_url, init) => {
    if (init.method === "POST") payload = JSON.parse(init.body);
    return { ok: true, status: 202, json: async () => ({ ...OPS, deployments: DEPLOYMENT_STATE }) };
  };
  const button = [...page.doc.querySelectorAll("button")].find((item) => item.textContent.startsWith("Roll back"));
  button.click();
  button.click();
  assert.strictEqual(payload, undefined);
  answer(true);
  await sleep(50);
  assert.deepStrictEqual(payload, { target: "ai-pm-agent", expected_commit: "a".repeat(40) });
  page.dom.window.close();
});

test("deployment manager missing and rollback failures are visible", async () => {
  const missing = await openPage("/ops", { respond: opsDeployments({ ok: false, error: "Deployment manager is not installed" }) });
  await sleep(50);
  assert.match(missing.doc.querySelector("main").textContent, /manager is not installed/);
  missing.dom.window.close();
  const failed = await openPage("/ops", { respond: opsDeployments({ ok: true, targets: [{ name: "ai-dashboard", status: "rollback_failed", error: "Health check failed" }] }) });
  await sleep(50);
  assert.match(failed.doc.querySelector("main").textContent, /rollback failed/);
  assert.match(failed.doc.querySelector("main").textContent, /Health check failed/);
  assert.strictEqual([...failed.doc.querySelectorAll("button")].some((button) => button.textContent.startsWith("Roll back")), false);
  failed.dom.window.close();
});

test("rollback controls disable during a job and declining confirmation sends nothing", async () => {
  const busy = await openPage("/ops", { respond: opsDeployments({ ...DEPLOYMENT_STATE,
    targets: [{ ...DEPLOYMENT_STATE.targets[0], status: "rolling_back" }] }) });
  await sleep(50);
  const busyButton = [...busy.doc.querySelectorAll("button")].find((button) => button.textContent.startsWith("Roll back"));
  assert.strictEqual(busyButton.disabled, true);
  busy.dom.window.close();
  const page = await openPage("/ops", { respond: opsDeployments(DEPLOYMENT_STATE) });
  await sleep(50);
  page.dom.window.Telegram.WebApp.showConfirm = (_message, answer) => answer(false);
  const button = [...page.doc.querySelectorAll("button")].find((item) => item.textContent.startsWith("Roll back"));
  button.click();
  assert.strictEqual(button.disabled, false);
  assert.deepStrictEqual(page.posts, []);
  page.dom.window.close();
});


test("failed recovery disables every rollback control and shows server recovery guidance", async () => {
  const state = { ok: true, targets: [
    { ...DEPLOYMENT_STATE.targets[0], status: "rollback_failed", current: { commit: "b".repeat(40), version: "v2", verified_at: "2026-10-02T11:00:00+00:00" } },
    { ...DEPLOYMENT_STATE.targets[0], name: "ai-dashboard" },
  ] };
  const page = await openPage("/ops", { respond: opsDeployments(state) });
  await sleep(50);
  const buttons = [...page.doc.querySelectorAll("button")].filter(button => button.textContent.startsWith("Roll back"));
  assert.strictEqual(buttons.length, 2);
  assert.strictEqual(buttons.every(button => button.disabled), true);
  assert.match(page.doc.querySelector("main").textContent, /ai-deploy recover/);
  assert.match(page.doc.querySelector("main").textContent, /ai-pm-agentrollback failed/);
  page.dom.window.close();
});

// ---------------------------------------------------------------- coding setup

const SETUP = {
  projects: [
    { name: "repo", repository: "owner/repo", active: true },
    { name: "channel-cast", repository: "ramunl/channelcast", active: false },
  ],
  planner: "codex", implementer: "codex",
  planner_options: ["codex", "claude"], implementer_options: ["codex", "claude"],
  busy: null,
  models: [
    { tool: "claude", model: "claude-sonnet-4-6", manageable: true, note: "", choices: ["claude-opus-5-5", "claude-sonnet-5-5"], choices_error: null },
    { tool: "codex", model: "gpt-5-codex", manageable: false, note: "Set in Codex's own config.", choices: [], choices_error: null },
    { tool: "claude-code", model: "opus", manageable: false, note: "Set in Claude Code's own config.", choices: [], choices_error: null },
  ],
  actions: [],
};
// Serves the coding window with a setup; results can be swapped in later.
function codingServer(setup = SETUP) {
  const state = { setup };
  const respond = async (name) => ({
    ok: true, status: 200,
    json: async () => (name === "coding"
      ? { ...CODING, snapshot: { ...CODING.snapshot, setup: state.setup } }
      : DATA[name]),
  });
  const onPost = async () => ({ ok: true, status: 202, json: async () => ({ id: "abc123" }) });
  return { state, options: { latencyMs: 10, respond, onPost } };
}
const buttonsIn = (page, text) => [...page.doc.querySelectorAll("main button")].filter((b) => b.textContent === text);

test("Coding window links to Projects, AI tools and Logs, and Back returns to Coding", async () => {
  const server = codingServer();
  const page = await openPage("/coding", server.options);
  await sleep(60);
  const links = [...page.doc.querySelectorAll("main a.nav-row")].map((a) => a.getAttribute("href"));
  assert.deepStrictEqual(links, ["/coding/projects", "/coding/ai", "/coding/logs"]);
  page.doc.querySelector('a[href="/coding/projects"]').click();
  await sleep(60);
  assert.strictEqual(page.state().path, "/coding/projects");
  assert.strictEqual(page.state().backVisible, true);
  page.back.handler();
  await sleep(400);
  assert.strictEqual(page.state().path, "/coding");
  assert.ok(page.dom.window.history.length <= 2);
});

test("a sub-window opened directly goes Back to its parent, not the overview", async () => {
  const page = await openPage("/coding/ai", codingServer().options);
  await sleep(60);
  page.back.handler();
  await sleep(60);
  assert.strictEqual(page.state().path, "/coding");
});

const radios = (page, name) => [...page.doc.querySelectorAll(`main input[type=radio][name="${name}"]`)];
const pick = (page, radio) => { radio.checked = true; radio.dispatchEvent(new page.dom.window.Event("change")); };
const checkedValue = (page, name) => (radios(page, name).find((r) => r.checked) || {}).value;

test("projects are radios; picking one sends the switch and shows the agent's refusal", async () => {
  const server = codingServer();
  const page = await openPage("/coding/projects", server.options);
  await sleep(60);
  assert.strictEqual(page.doc.querySelectorAll("main button").length, 1);  // only "Add"
  assert.strictEqual(checkedValue(page, "project"), "repo");
  pick(page, radios(page, "project")[1]);
  await sleep(60);
  assert.deepStrictEqual(page.bodies, [{ action: "use_project", args: { name: "channel-cast" } }]);
  server.state.setup = { ...SETUP, actions: [{ id: "abc123", status: "failed", message: "Cannot switch projects while a task is running." }] };
  page.dom.window.eval("refresh()");
  await sleep(60);
  assert.match(page.text("alert"), /Cannot switch projects while a task is running/);
  assert.strictEqual(checkedValue(page, "project"), "repo");
});

test("busy agent: project radios are disabled with the reason", async () => {
  const page = await openPage("/coding/projects", codingServer({ ...SETUP, busy: "2 task(s) are queued" }).options);
  await sleep(60);
  assert.ok(radios(page, "project").every((r) => r.disabled));
  assert.match(page.doc.querySelector("main").textContent, /Switching is disabled: 2 task\(s\) are queued/);
});

test("a picked radio does not stop the page from refreshing", async () => {
  const server = codingServer();
  const page = await openPage("/coding/ai", server.options);
  await sleep(60);
  radios(page, "planner")[0].focus();
  server.state.setup = { ...SETUP, planner: "claude" };
  page.dom.window.eval("refresh()");
  await sleep(60);
  assert.strictEqual(checkedValue(page, "planner"), "claude");
});

test("add repository: validated input, kept while typing, then sent", async () => {
  const page = await openPage("/coding/projects", codingServer().options);
  await sleep(60);
  const input = page.doc.querySelector("main input[type=text]");
  const add = buttonsIn(page, "Add")[0];
  assert.strictEqual(add.disabled, true);
  input.focus();
  input.value = "ramunl/ai-dashb";
  input.dispatchEvent(new page.dom.window.Event("input"));
  page.dom.window.eval("refresh()");
  await sleep(60);
  assert.strictEqual(page.doc.querySelector("main input[type=text]"), input, "field replaced while typing");
  input.value = "not a repo; rm -rf /";
  input.dispatchEvent(new page.dom.window.Event("input"));
  assert.strictEqual(add.disabled, true);
  input.value = "ramunl/ai-dashboard";
  input.dispatchEvent(new page.dom.window.Event("input"));
  add.click();
  await sleep(60);
  assert.deepStrictEqual(page.bodies, [{ action: "add_repository", args: { repository: "ramunl/ai-dashboard" } }]);
});

test("add repository accepts GitHub URLs and sends the repository name", async () => {
  const page = await openPage("/coding/projects", codingServer().options);
  await sleep(60);
  const input = page.doc.querySelector("main input[type=text]");
  const add = buttonsIn(page, "Add")[0];
  for (const value of ["https://example.com/ramunl/arkanoid2d", "https://github.com/ramunl/arkanoid2d/issues"]) {
    input.value = value;
    input.dispatchEvent(new page.dom.window.Event("input"));
    assert.strictEqual(add.disabled, true);
  }
  for (const value of ["https://github.com/ramunl/arkanoid2d", " https://github.com/ramunl/arkanoid2d.git/ "]) {
    input.value = value;
    input.dispatchEvent(new page.dom.window.Event("input"));
    assert.strictEqual(add.disabled, false);
  }
  add.click();
  await sleep(60);
  assert.deepStrictEqual(page.bodies, [{ action: "add_repository", args: { repository: "ramunl/arkanoid2d" } }]);
});

test("roles are radios and the models card follows the tools in use", async () => {
  const server = codingServer({ ...SETUP, planner: "claude", implementer: "codex" });
  const page = await openPage("/coding/ai", server.options);
  await sleep(60);
  const modelText = () => [...page.doc.querySelectorAll("main section")]
    .find(node => node.querySelector("h2")?.textContent === "Models").textContent;
  let text = modelText();
  assert.match(text, /Claude API · planner/);
  assert.match(text, /Codex · implementer/);
  assert.doesNotMatch(text, /Claude Code/);
  pick(page, radios(page, "implementer")[1]);
  await sleep(60);
  assert.deepStrictEqual(page.bodies, [{ action: "set_implementer", args: { value: "claude" } }]);

  server.state.setup = { ...SETUP, planner: "codex", implementer: "claude" };
  page.dom.window.eval("refresh()");
  await sleep(60);
  text = modelText();
  assert.match(text, /Codex · planner/);
  assert.match(text, /Claude Code · implementer/);
  assert.doesNotMatch(text, /Claude API/);
  assert.strictEqual(radios(page, "model-claude").length, 0);
});

test("the current Claude model is shown and selected even if the API list omits it", async () => {
  const page = await openPage("/coding/ai", codingServer({ ...SETUP, planner: "claude" }).options);
  await sleep(60);
  assert.match(page.doc.querySelector("main").textContent, /Currentclaude-sonnet-4-6/);
  assert.deepStrictEqual(radios(page, "model-claude").map((r) => r.value),
    ["claude-sonnet-4-6", "claude-opus-5-5", "claude-sonnet-5-5"]);
  assert.strictEqual(checkedValue(page, "model-claude"), "claude-sonnet-4-6");
});

test("switching the model asks first; declining keeps the current one selected", async () => {
  const page = await openPage("/coding/ai", codingServer({ ...SETUP, planner: "claude" }).options);
  await sleep(60);
  const asked = [];
  page.dom.window.Telegram.WebApp.showConfirm = (message, callback) => { asked.push(message); callback(false); };
  pick(page, radios(page, "model-claude")[1]);
  await sleep(30);
  assert.deepStrictEqual(page.bodies, []);
  assert.strictEqual(checkedValue(page, "model-claude"), "claude-sonnet-4-6");
  page.dom.window.Telegram.WebApp.showConfirm = (message, callback) => { asked.push(message); callback(true); };
  pick(page, radios(page, "model-claude")[1]);
  await sleep(60);
  assert.match(asked[0], /Switch Claude API to claude-opus-5-5\?.*restarts/);
  assert.deepStrictEqual(page.bodies, [{ action: "switch_model", args: { tool: "claude", model: "claude-opus-5-5" } }]);
});

test("an older agent without setup data gets a clear note", async () => {
  const page = await openPage("/coding/projects", { latencyMs: 10 });
  await sleep(60);
  assert.match(page.doc.querySelector("main").textContent, /Update the coding agent to manage its setup here/);
});

test("deployments are compact rows; rollback only when there is an earlier version", async () => {
  const now = new Date(Date.now() - 120 * 1000).toISOString();
  const same = { commit: "c".repeat(40), version: "0.3.0", verified_at: now };
  const state = { ok: true, targets: [
    { name: "ai-coding-agent", status: "healthy", current: same, previous: same },
    { name: "ai-pm-agent", status: "healthy", current: { ...same, commit: "d".repeat(40) },
      previous: { commit: "e".repeat(40), version: "0.0.9", verified_at: now } },
  ] };
  const page = await openPage("/ops", { respond: opsDeployments(state) });
  await sleep(60);
  const items = [...page.doc.querySelectorAll("details.deploy-item")];
  assert.strictEqual(items.length, 2);
  assert.ok(items.every((item) => !item.open), "details start closed");
  assert.match(items[0].querySelector("summary").textContent, /ai-coding-agentverified 2m ago0\.3\.0 · ccccccc/);
  const deployCard = page.doc.querySelector("details.deploy-item").closest("section");
  assert.doesNotMatch(deployCard.textContent, /2026-|T\d\d:\d\d/);
  // Same commit before and after: nothing to roll back to.
  assert.strictEqual(items[0].querySelector("button.danger-button"), null);
  assert.match(items[0].textContent, /No earlier verified version/);
  assert.strictEqual(items[1].querySelector("button.danger-button").textContent, "Roll back to 0.0.9 · eeeeeee");
  assert.ok(items.every((item) => item.querySelector("button.deploy-button")), "every agent can be deployed");
});

test("an opened deployment stays open across refreshes", async () => {
  const page = await openPage("/ops", { respond: opsDeployments(DEPLOYMENT_STATE) });
  await sleep(60);
  const item = page.doc.querySelector("details.deploy-item");
  item.open = true;
  item.dispatchEvent(new page.dom.window.Event("toggle"));
  page.dom.window.eval("refresh()");
  await sleep(60);
  assert.strictEqual(page.doc.querySelector("details.deploy-item").open, true);
});

test("last model switch result remains visible after its temporary notice expires", async () => {
  const setup = { ...SETUP, actions: [{ id: "old", action: "switch_model", status: "failed", message: "Restart could not be scheduled", at: 1 }] };
  const server = codingServer(setup);
  const page = await openPage("/coding/ai", server.options);
  await sleep(60);
  assert.match(page.doc.querySelector("main").textContent, /Last model switchfailed: Restart could not be scheduled/);
  await page.dom.window.eval("refresh()");
  assert.match(page.doc.querySelector("main").textContent, /Restart could not be scheduled/);
  page.dom.window.close();
});


test("Claude limits show age of real usage readings without claiming freshness", async () => {
  const page = await openPage("/coding", { latencyMs: 10 });
  await sleep(60);
  const limits = { claude: { status: "ok", checked_at: Date.now() / 1000 - 7200, windows: [] } };
  page.dom.window.eval(`document.getElementById("view").replaceChildren(limitsCard(${JSON.stringify(limits)}))`);
  assert.match(page.text("view"), /Read 2h.*ago · last known reading/);
  page.dom.window.close();
});

test("cards flow in columns without gaps; alerts span the full width", async () => {
  const css = fs.readFileSync(path.join(__dirname, "../../ai_dashboard/static/styles.css"), "utf8");
  assert.match(css, /#view \{[^}]*columns: 20rem;/s);
  assert.match(css, /#view > section \{[^}]*break-inside: avoid;/s);
  assert.match(css, /#view > :not\(section\) \{ column-span: all; \}/);
  const page = await openPage("/", { respond: answer(WITH_PROBLEM) });
  await sleep(60);
  const attention = [...page.doc.querySelectorAll("main section")]
    .find((node) => node.querySelector("h2").textContent === "Needs attention");
  assert.ok(attention.classList.contains("card-wide"));
  const agents = [...page.doc.querySelectorAll("main section")]
    .find((node) => node.querySelector("h2").textContent === "Agents");
  assert.ok(!agents.classList.contains("card-wide"));
  // Full-width nodes come first whatever order the page lists them in.
  const order = page.dom.window.eval(`layoutOrder([card("A"), wideCard("W"), (() => { const n = card("L"); n.classList.add("card-wide", "card-last"); return n; })(), el("div", "note"), card("B")]).map((n) => n.textContent)`);
  assert.deepStrictEqual([...order], ["W", "note", "A", "B", "L"]);
});

// ---------------------------------------------------------------- logs card

const logsCardOf = (page) => [...page.doc.querySelectorAll("main section")]
  .find((node) => node.querySelector("h2") && node.querySelector("h2").textContent === "Logs");

test("Ops window loads logs once and shows the lines, full width at the end", async () => {
  const page = await openPage("/ops", { latencyMs: 10 });
  await sleep(80);
  const card = logsCardOf(page);
  assert.ok(card.classList.contains("card-wide") && card.classList.contains("card-last"));
  assert.match(card.querySelector("pre").textContent, /started\n.*idle/s);
  assert.deepStrictEqual(page.logRequests, ["logs?unit=&errors=0"]);
  // The 5-second refresh redraws the window but neither reloads nor replaces the card.
  page.dom.window.eval("refresh()");
  await sleep(60);
  assert.strictEqual(logsCardOf(page), card);
  assert.strictEqual(page.logRequests.length, 1);
});

test("picking a service or the errors filter reloads with that choice", async () => {
  const page = await openPage("/ops", {
    latencyMs: 10,
    logs: (name) => ({ ...LOGS, unit: new URLSearchParams(name.split("?")[1]).get("unit") || "ai-coding-agent", lines: [] }),
  });
  await sleep(80);
  const pick = (label) => [...logsCardOf(page).querySelectorAll("button")].find((b) => b.textContent === label).click();
  pick("ai-pm-agent");
  await sleep(60);
  pick("Errors (24 h)");
  await sleep(60);
  assert.deepStrictEqual(page.logRequests.slice(1), ["logs?unit=ai-pm-agent&errors=0", "logs?unit=ai-pm-agent&errors=1"]);
  const pressed = [...logsCardOf(page).querySelectorAll('button[aria-pressed="true"]')].map((b) => b.textContent);
  assert.deepStrictEqual(pressed, ["ai-pm-agent", "Errors (24 h)"]);
  assert.match(logsCardOf(page).textContent, /No errors in the last 24 hours/);
});

test("a failed logs request is shown in the card", async () => {
  const page = await openPage("/ops", { latencyMs: 10, logs: () => ({ ok: false, error: "journalctl is not available or timed out", units: [] }) });
  await sleep(80);
  assert.match(logsCardOf(page).textContent, /journalctl is not available/);
});

// ---------------------------------------------------------------- services card

const servicesCardOf = (page) => [...page.doc.querySelectorAll("main section")]
  .find((node) => node.querySelector("h2") && node.querySelector("h2").textContent === "Services");
const restartButtons = (page) => [...servicesCardOf(page).querySelectorAll("button")];
const opsServer = (overrides = {}) => ({
  latencyMs: 10,
  respond: async (name) => ({ ok: true, status: 200,
    json: async () => (name === "ops" ? { ...OPS, ...overrides } : DATA[name]) }),
});

test("Services card lists the whitelisted services with state and uptime", async () => {
  const page = await openPage("/ops", opsServer());
  await sleep(60);
  const text = servicesCardOf(page).textContent;
  assert.match(text, /ai-coding-agentactive · up 1h 0mRestart/);
  assert.match(text, /ai-pm-agentfailedRestart/);
  assert.strictEqual(restartButtons(page).length, 3);
});

test("restart asks first, then sends only the service name", async () => {
  const page = await openPage("/ops", opsServer());
  await sleep(60);
  const asked = [];
  page.dom.window.Telegram.WebApp.showConfirm = (message, callback) => { asked.push(message); callback(false); };
  restartButtons(page)[1].click();
  await sleep(30);
  assert.deepStrictEqual(page.posts, []);
  assert.strictEqual(restartButtons(page)[1].disabled, false);
  page.dom.window.Telegram.WebApp.showConfirm = (message, callback) => { asked.push(message); callback(true); };
  restartButtons(page)[1].click();
  await sleep(60);
  assert.strictEqual(asked[0], "Restart ai-pm-agent?");
  assert.deepStrictEqual(page.posts, ["/api/ops/restart"]);
  assert.deepStrictEqual(page.bodies, [{ service: "ai-pm-agent" }]);
  assert.strictEqual(restartButtons(page)[1].textContent, "Restarting…");
});

test("restart warnings: a running task, and the dashboard itself", async () => {
  const agents = LAUNCHER.agents.map((agent) => (agent.name === "coding"
    ? { ...agent, unit: "ai-coding-agent", detail: "running feature/x · Polling CI" } : agent));
  const page = await openPage("/ops", opsServer({ agents }));
  await sleep(60);
  const asked = [];
  page.dom.window.Telegram.WebApp.showConfirm = (message, callback) => { asked.push(message); callback(false); };
  restartButtons(page)[0].click();
  restartButtons(page)[2].click();
  await sleep(30);
  assert.match(asked[0], /task will be interrupted/);
  assert.match(asked[1], /dashboard reconnects in a few seconds/);
});

test("a refused restart is shown and the button comes back", async () => {
  const page = await openPage("/ops", {
    ...opsServer(),
    onPost: async () => ({ ok: false, status: 502, json: async () => ({ ok: false, error: "Unit not found" }) }),
  });
  await sleep(60);
  page.dom.window.Telegram.WebApp.showConfirm = (message, callback) => callback(true);
  restartButtons(page)[0].click();
  await sleep(60);
  assert.match(page.text("alert"), /Restart of ai-coding-agent failed: Unit not found/);
  assert.strictEqual(restartButtons(page)[0].textContent, "Restart");
});

test("without ai-service the card explains instead of offering buttons", async () => {
  const page = await openPage("/ops", opsServer({ service_control: { ok: false, error: "ai-service is not installed on this server", services: [] } }));
  await sleep(60);
  assert.match(servicesCardOf(page).textContent, /ai-service is not installed/);
  assert.strictEqual(restartButtons(page).length, 0);
});

// ---------------------------------------------------------------- updates card

const updatesCardOf = (page) => [...page.doc.querySelectorAll("main section")]
  .find((node) => node.querySelector("h2") && node.querySelector("h2").textContent === "Updates");
const updateButtons = (page) => [...updatesCardOf(page).querySelectorAll("button")];
const PACKAGE_REPORT = { ok: true, total: 3, security: ["openssl"], stable: ["curl"], untested: ["vim"],
  checked_at: Date.now() / 1000 - 120, reboot_required: true };
const withPackages = (packages) => opsServer({ packages: { running: null, report: null, last_upgrade: null, ...packages } });

test("Updates card offers only a check until one has run", async () => {
  const page = await openPage("/ops", withPackages({}));
  await sleep(60);
  assert.match(updatesCardOf(page).textContent, /Not checked since the dashboard started/);
  assert.deepStrictEqual(updateButtons(page).map((button) => button.textContent), ["Check for updates"]);
  updateButtons(page)[0].click();
  await sleep(60);
  assert.deepStrictEqual(page.posts, ["/api/ops/packages"]);
  assert.deepStrictEqual(page.bodies, [{ action: "check" }]);
});

test("Updates card lists what is available and asks before upgrading", async () => {
  const page = await openPage("/ops", withPackages({ report: PACKAGE_REPORT }));
  await sleep(60);
  const text = updatesCardOf(page).textContent;
  assert.match(text, /Available3 · [23]m agoSecurity1openssl, curl, vimChecked[23]m ago/);
  assert.match(text, /Rebootrequired to finish updates/);
  let asked = confirmWith(page, false);
  updateButtons(page)[1].click();
  await sleep(60);
  assert.match(asked[0], /Upgrade 3 packages\?/);
  assert.deepStrictEqual(page.posts, []);
  asked = confirmWith(page, true);
  updateButtons(page)[1].click();
  updateButtons(page)[1].click();  // double tap
  await sleep(60);
  assert.strictEqual(asked.length, 1);
  assert.deepStrictEqual(page.bodies, [{ action: "upgrade" }]);
});

test("Updates card is locked while a run is active and shows the last upgrade", async () => {
  const page = await openPage("/ops", withPackages({ running: "upgrade", report: PACKAGE_REPORT,
    last_upgrade: { ok: false, error: "E: dpkg was interrupted" } }));
  await sleep(60);
  assert.deepStrictEqual(updateButtons(page).map((button) => [button.textContent, button.disabled]),
    [["Check for updates", true], ["Upgrading…", true]]);
  assert.match(updatesCardOf(page).textContent, /Last upgradefailedE: dpkg was interrupted/);
});

test("Updates card hides Upgrade when nothing is pending and reports a refused start", async () => {
  const page = await openPage("/ops", { ...withPackages({ report: { ...PACKAGE_REPORT, total: 0, security: [], stable: [], untested: [] } }),
    onPost: async () => ({ ok: false, status: 409, json: async () => ({ error: "a package run is already active" }) }) });
  await sleep(60);
  assert.match(updatesCardOf(page).textContent, /Availableup to date/);
  assert.strictEqual(updateButtons(page).length, 1);
  updateButtons(page)[0].click();
  await sleep(60);
  assert.match(page.text("alert"), /Package check did not start: a package run is already active/);
  assert.strictEqual(updateButtons(page)[0].disabled, false);
});

// ---------------------------------------------------------------- AI tools card

const toolsCardOf = (page) => [...page.doc.querySelectorAll("main section")]
  .find((node) => node.querySelector("h2") && node.querySelector("h2").textContent === "AI tools");
const toolButtons = (page) => [...toolsCardOf(page).querySelectorAll("button")];
const TOOL_REPORT = { ok: true, checked_at: Date.now() / 1000 - 120, tools: [
  { name: "codex", package: "@openai/codex", version: null, latest: "0.9.0", update_available: false },
  { name: "claude", package: "@anthropic-ai/claude-code", version: "2.1.0 (Claude Code)", latest: "2.2.0", update_available: true },
] };
const withTools = (state) => opsServer({ ai_tools: { running: null, report: null, last_update: null, ...state } });

test("AI tools card offers only a check until one has run", async () => {
  const page = await openPage("/ops", withTools({}));
  await sleep(60);
  assert.deepStrictEqual(toolButtons(page).map((button) => button.textContent), ["Check versions"]);
  toolButtons(page)[0].click();
  await sleep(60);
  assert.deepStrictEqual(page.posts, ["/api/ops/tools"]);
  assert.deepStrictEqual(page.bodies, [{ action: "check" }]);
});

test("AI tools card offers Update only where a newer version exists, after a confirmation", async () => {
  const page = await openPage("/ops", withTools({ report: TOOL_REPORT }));
  await sleep(60);
  const text = toolsCardOf(page).textContent;
  assert.match(text, /codexnot installed/);
  assert.match(text, /claude2\.1\.0 \(Claude Code\) · 2\.2\.0 availableUpdate/);
  assert.deepStrictEqual(toolButtons(page).map((button) => button.textContent), ["Update", "Check versions"]);
  let asked = confirmWith(page, false);
  toolButtons(page)[0].click();
  await sleep(60);
  assert.match(asked[0], /Update claude to 2\.2\.0\?/);
  assert.deepStrictEqual(page.posts, []);
  asked = confirmWith(page, true);
  toolButtons(page)[0].click();
  toolButtons(page)[0].click();  // double tap
  await sleep(60);
  assert.strictEqual(asked.length, 1);
  assert.deepStrictEqual(page.bodies, [{ action: "update", tool: "claude" }]);
});

test("AI tools card is locked while a run is active and shows a failed update", async () => {
  const page = await openPage("/ops", withTools({ running: "claude", report: TOOL_REPORT,
    last_update: { ok: false, name: "claude", error: "npm ERR! EACCES" } }));
  await sleep(60);
  assert.deepStrictEqual(toolButtons(page).map((button) => [button.textContent, button.disabled]),
    [["Updating…", true], ["Check versions", true]]);
  assert.match(toolsCardOf(page).textContent, /Last updateclaude failednpm ERR! EACCES/);
});

// ---------------------------------------------------------------- reboot

const rebootButtonOf = (page) => page.doc.querySelector("button.reboot-button");
const answerInTurn = (page, answers) => {
  const asked = [];
  page.dom.window.Telegram.WebApp.showConfirm = (message, callback) => { asked.push(message); callback(answers[asked.length - 1]); };
  return asked;
};

test("reboot needs two confirmations and sends only the fixed body", async () => {
  const page = await openPage("/ops", opsServer());
  await sleep(60);
  let asked = answerInTurn(page, [false]);
  rebootButtonOf(page).click();
  await sleep(30);
  assert.match(asked[0], /Reboot the server\?/);
  asked = answerInTurn(page, [true, false]);
  rebootButtonOf(page).click();
  await sleep(30);
  assert.deepStrictEqual(asked.length, 2);
  assert.deepStrictEqual(page.posts, []);
  answerInTurn(page, [true, true]);
  const button = rebootButtonOf(page);
  button.click();
  button.click();  // double tap
  await sleep(60);
  assert.deepStrictEqual(page.posts, ["/api/ops/reboot"]);
  assert.deepStrictEqual(page.bodies, [{ confirm: "reboot" }]);
  assert.strictEqual(rebootButtonOf(page).textContent, "Rebooting…");
  assert.strictEqual(rebootButtonOf(page).disabled, true);
});

test("a refused reboot says why and frees the button; no ai-service, no button", async () => {
  const refused = await openPage("/ops", { ...opsServer({ packages: { running: null, last_upgrade: null,
    report: { ok: true, total: 0, security: [], stable: [], untested: [], checked_at: 1, reboot_required: true } } }),
    onPost: async () => ({ ok: false, status: 409, json: async () => ({ error: "a package upgrade is running" }) }) });
  await sleep(60);
  assert.match(refused.doc.querySelector("main").textContent, /A reboot is required to finish installed updates/);
  answerInTurn(refused, [true, true]);
  rebootButtonOf(refused).click();
  await sleep(60);
  assert.match(refused.text("alert"), /Reboot did not start: a package upgrade is running/);
  assert.strictEqual(rebootButtonOf(refused).disabled, false);
  const missing = await openPage("/ops", opsServer({ service_control: { ok: false, error: "ai-service is not installed", services: [] } }));
  await sleep(60);
  assert.strictEqual(rebootButtonOf(missing), null);
});

// ---------------------------------------------------------------- deploy latest

const deployButtonOf = (page) => page.doc.querySelector("button.deploy-button");

test("Deploy latest main asks first, then sends only the target", async () => {
  const page = await openPage("/ops", { respond: opsDeployments(DEPLOYMENT_STATE) });
  await sleep(50);
  let asked = confirmWith(page, false);
  deployButtonOf(page).click();
  await sleep(30);
  assert.match(asked[0], /Deploy the latest main to ai-pm-agent\? The service will restart\./);
  assert.deepStrictEqual(page.posts, []);
  assert.strictEqual(deployButtonOf(page).disabled, false);
  asked = confirmWith(page, true);
  const button = deployButtonOf(page);
  button.click();
  button.click();  // double tap
  await sleep(60);
  assert.strictEqual(asked.length, 1);
  assert.deepStrictEqual(page.posts, ["/api/ops/deploy"]);
  assert.deepStrictEqual(page.bodies, [{ target: "ai-pm-agent" }]);
});

test("Deploy is disabled while a deployment runs and a refusal is shown", async () => {
  const busy = await openPage("/ops", { respond: opsDeployments({ ...DEPLOYMENT_STATE,
    targets: [{ ...DEPLOYMENT_STATE.targets[0], status: "deploying" }] }) });
  await sleep(50);
  assert.strictEqual(deployButtonOf(busy).disabled, true);
  const page = await openPage("/ops", { respond: opsDeployments(DEPLOYMENT_STATE),
    onPost: async () => ({ ok: false, status: 409, json: async () => ({ error: "A deployment operation is already running" }) }) });
  await sleep(50);
  confirmWith(page, true);
  deployButtonOf(page).click();
  await sleep(60);
  assert.match(page.text("alert"), /Deployment request failed: A deployment operation is already running/);
});

// ---------------------------------------------------------------- coding work card

const workCardOf = (page) => [...page.doc.querySelectorAll("main section")]
  .find((node) => node.querySelector("h2") && node.querySelector("h2").textContent === "Work");
const workButtons = (page) => [...workCardOf(page).querySelectorAll("button")].map((button) => button.textContent);
const codingWork = (work, extra = {}) => ({
  latencyMs: 10,
  respond: async (name) => ({ ok: true, status: 200,
    json: async () => (name === "coding" ? { ...CODING, snapshot: { ...CODING.snapshot, ...work } } : DATA[name]) }),
  ...extra,
});
const queuedPost = { onPost: async () => ({ ok: true, status: 202, json: async () => ({ id: "abcd1234" }) }) };

test("Work card offers to start new work when nothing is pending", async () => {
  const page = await openPage("/coding", codingWork({}));
  await sleep(60);
  assert.match(workCardOf(page).textContent, /QueueemptyLast runnone yet/);
  assert.ok(workCardOf(page).querySelector("textarea.work-draft"));
  assert.deepStrictEqual(workButtons(page), ["Plan", "Implement", "Bugfix"]);
});

test("an unapproved plan offers Approve and Cancel; Approve sends at once, only once", async () => {
  const page = await openPage("/coding", codingWork({ pending_plan: { id: "p", feature: "add login", revision: 2, approved: false } }, queuedPost));
  await sleep(60);
  assert.match(workCardOf(page).textContent, /Planadd login · revision 2waiting for approval/);
  assert.deepStrictEqual(workButtons(page), ["Approve", "Revise", "Cancel"]);
  const approve = buttonNamed(page, "Approve");
  approve.click();
  approve.click();  // double tap
  await sleep(60);
  assert.deepStrictEqual(page.posts, ["/api/coding/actions"]);
  assert.deepStrictEqual(page.bodies, [{ action: "approve_plan", args: {} }]);
});

test("a verification blocker replaces approval with a working revision action", async () => {
  const plan = { ...PLAN, approved: false, approval_blocker: "Select a verification profile." };
  const page = await openPage("/coding", codingWork({ pending_plan: plan }, queuedPost));
  await sleep(60);
  assert.match(workCardOf(page).textContent, /Needs revision/);
  assert.match(workCardOf(page).textContent, /Select a verification profile/);
  assert.deepStrictEqual(workButtons(page), ["Revise plan", "Cancel"]);
  buttonNamed(page, "Revise plan").click();
  await sleep(40);
  assert.ok(workCardOf(page).querySelector("textarea"));
  assert.deepStrictEqual(page.posts, []);
});

test("a blocked split recommendation offers confirmation for the split only", async () => {
  const plan = { ...PLAN, approved: false, approval_blocker: "No automated profile.",
    can_split_milestones: true, scope_assessment: { recommend_split: true } };
  const page = await openPage("/coding", codingWork({ pending_plan: plan }, queuedPost));
  await sleep(60);
  const advice = page.doc.querySelector(".plan-scope-advice").textContent;
  assert.match(advice, /Revise plan/);
  assert.match(advice, /confirm the split/);
  assert.doesNotMatch(advice, /approving|confirm and run/i);
  assert.deepStrictEqual(workButtons(page), ["Revise plan", "Split into tasks", "Cancel"]);
  const asked = confirmWith(page, false);
  buttonNamed(page, "Split into tasks").click();
  assert.equal(asked.length, 1);
  assert.deepStrictEqual(page.posts, []);
});

test("an approved plan runs only after a confirmation that names the cost", async () => {
  const page = await openPage("/coding", codingWork({ pending_branch: "feat/login",
    pending_plan: { id: "p", feature: "add login", revision: 2, approved: true } }, queuedPost));
  await sleep(60);
  assert.deepStrictEqual(workButtons(page), ["Confirm and run", "Revise", "Cancel"]);
  let asked = confirmWith(page, false);
  buttonNamed(page, "Confirm and run").click();
  await sleep(30);
  assert.match(asked[0], /Queue feat\/login and run it\? This uses AI tokens and opens a pull request\./);
  assert.deepStrictEqual(page.posts, []);
  assert.strictEqual(buttonNamed(page, "Confirm and run").disabled, false);
  asked = confirmWith(page, true);
  buttonNamed(page, "Confirm and run").click();
  await sleep(60);
  assert.deepStrictEqual(page.bodies, [{ action: "confirm_work", args: {} }]);
});

test("Cancel and Remove ask first and send the exact target", async () => {
  const page = await openPage("/coding", codingWork({ pending_branch: "fix/crash", running: { status: "RUNNING", branch: "feat/a", phase: "tests" },
    queue: [{ id: 7, branch: "feat/b", label: "implementation" }, { id: 8, branch: "fix/c", label: "bugfix" }] }, queuedPost));
  await sleep(60);
  assert.deepStrictEqual(workButtons(page), ["Confirm and run", "Cancel", "Remove", "Remove"]);
  const asked = confirmWith(page, true);
  [...workCardOf(page).querySelectorAll("button")][3].click();
  await sleep(60);
  assert.match(asked[0], /Remove queued task #8 \(fix\/c\)\?/);
  assert.deepStrictEqual(page.bodies, [{ action: "remove_queued", args: { task: "8" } }]);
});

test("a queue left without a runner can be started; a bugfix question points to the chat", async () => {
  const stalled = await openPage("/coding", codingWork({ queue: [{ id: 7, branch: "feat/b", label: "implementation" }] }));
  await sleep(60);
  assert.deepStrictEqual(workButtons(stalled), ["Plan", "Implement", "Bugfix", "Remove", "Run the queue"]);
  const bugfix = await openPage("/coding", codingWork({ awaiting_bugfix_answer: true }));
  await sleep(60);
  assert.match(workCardOf(bugfix).textContent, /Answer in the bot chat with \/answer\./);
  assert.deepStrictEqual(workButtons(bugfix), ["Cancel"]);
});

test("a refused work request is shown and the last run keeps its PR link", async () => {
  const page = await openPage("/coding", codingWork({ pending_branch: "feat/x",
    last_execution: { branch: "feat/old", tests: "passed", files_changed: ["a", "b"], pr_url: "https://github.com/o/r/pull/1" } },
  { onPost: async () => ({ ok: false, status: 409, json: async () => ({ error: "agent inbox is not configured" }) }) }));
  await sleep(60);
  assert.match(workCardOf(page).textContent, /feat\/oldpassed · 2 file\(s\)/);
  assert.ok(workCardOf(page).querySelector("a"));
  confirmWith(page, true);
  buttonNamed(page, "Cancel").click();
  await sleep(60);
  assert.match(page.text("alert"), /Not sent: agent inbox is not configured/);
});

// ---------------------------------------------------------------- start new work

const typeDraft = (page, text) => {
  const draft = workCardOf(page).querySelector("textarea");
  draft.value = text;
  draft.dispatchEvent(new page.dom.window.Event("input", { bubbles: true }));
};

test("starting work needs text and a confirmation, and sends one normalized line", async () => {
  const page = await openPage("/coding", codingWork({}, queuedPost));
  await sleep(60);
  const asked = confirmWith(page, true);
  buttonNamed(page, "Plan").click();
  assert.match(page.text("alert"), /Describe the feature or the bug first/);
  assert.strictEqual(asked.length, 0);
  typeDraft(page, "  add a login\n page  ");
  const implement = buttonNamed(page, "Implement");
  implement.click();
  implement.click();  // double tap
  await sleep(60);
  assert.strictEqual(asked.length, 1);
  assert.match(asked[0], /Plan and prepare "add a login page"\? This uses AI tokens/);
  assert.deepStrictEqual(page.bodies, [{ action: "start_work", args: { kind: "implement", text: "add a login page" } }]);
});

test("declining keeps the draft; the draft survives a refresh until the agent accepts it", async () => {
  const state = { actions: [] };
  const page = await openPage("/coding", {
    latencyMs: 10,
    respond: async (name) => ({ ok: true, status: 200,
      json: async () => (name === "coding" ? { ...CODING, snapshot: { ...CODING.snapshot, setup: { ...SETUP, actions: state.actions } } } : DATA[name]) }),
    onPost: async () => ({ ok: true, status: 202, json: async () => ({ id: "abcd1234" }) }),
  });
  await sleep(60);
  typeDraft(page, "fix the crash on start");
  confirmWith(page, false);
  buttonNamed(page, "Bugfix").click();
  await sleep(30);
  assert.deepStrictEqual(page.posts, []);
  await page.dom.window.eval("refresh()");
  await sleep(40);
  assert.strictEqual(workCardOf(page).querySelector("textarea").value, "fix the crash on start");
  confirmWith(page, true);
  buttonNamed(page, "Bugfix").click();
  await sleep(60);
  assert.deepStrictEqual(page.bodies, [{ action: "start_work", args: { kind: "bugfix", text: "fix the crash on start" } }]);
  assert.strictEqual(workCardOf(page).querySelector("textarea").value, "fix the crash on start");
  state.actions = [{ id: "abcd1234", action: "start_work", status: "done", message: "Checking whether the bug report is actionable..." }];
  await page.dom.window.eval("refresh()");
  await sleep(40);
  await page.dom.window.eval("refresh()");
  await sleep(40);
  assert.strictEqual(workCardOf(page).querySelector("textarea").value, "");
  assert.match(page.text("alert"), /Checking whether the bug report is actionable\.\.\. The result will arrive in the bot chat\./);
});

test("a refused start keeps the draft and shows the agent's reason", async () => {
  const state = { actions: [] };
  const page = await openPage("/coding", {
    latencyMs: 10,
    respond: async (name) => ({ ok: true, status: 200,
      json: async () => (name === "coding" ? { ...CODING, snapshot: { ...CODING.snapshot, setup: { ...SETUP, actions: state.actions } } } : DATA[name]) }),
    onPost: async () => ({ ok: true, status: 202, json: async () => ({ id: "abcd1234" }) }),
  });
  await sleep(60);
  typeDraft(page, "add search");
  confirmWith(page, true);
  buttonNamed(page, "Plan").click();
  await sleep(60);
  state.actions = [{ id: "abcd1234", action: "start_work", status: "failed", message: "A request is already being planned; wait for the bot chat." }];
  await page.dom.window.eval("refresh()");
  await sleep(40);
  await page.dom.window.eval("refresh()");
  await sleep(40);
  assert.match(page.text("alert"), /already being planned/);
  assert.strictEqual(workCardOf(page).querySelector("textarea").value, "add search");
});

// ---------------------------------------------------------------- plan details

const PLAN = { id: "p1", feature: "add login", revision: 2, approved: false, branch: "feature/login",
  summary: "Add a login page with a session cookie.", files: ["app/login.py", "tests/test_login.py"],
  steps: ["Write the form", "Check the password", "Add tests"], risks: ["Sessions are new here"] };

test("a pending plan shows its summary, with files, steps and risks under Details", async () => {
  const page = await openPage("/coding", codingWork({ pending_plan: PLAN }));
  await sleep(60);
  const card = workCardOf(page);
  assert.strictEqual(card.querySelector(".plan-summary").textContent, "Add a login page with a session cookie.");
  const details = card.querySelector("details.plan-details");
  assert.strictEqual(details.open, false);
  assert.strictEqual(details.querySelector("summary").textContent, "Details · 3 steps · 2 files");
  assert.match(details.textContent, /Branchfeature\/login/);
  assert.deepStrictEqual([...details.querySelectorAll("ol li")].map((n) => n.textContent), PLAN.steps);
  assert.deepStrictEqual([...details.querySelectorAll("ul li")].map((n) => n.textContent), [...PLAN.files, ...PLAN.risks]);
  assert.deepStrictEqual(workButtons(page), ["Approve", "Revise", "Cancel"]);
});

test("opened plan details stay open across refreshes, until the plan changes", async () => {
  const state = { plan: PLAN };
  const page = await openPage("/coding", {
    latencyMs: 10,
    respond: async (name) => ({ ok: true, status: 200,
      json: async () => (name === "coding" ? { ...CODING, snapshot: { ...CODING.snapshot, pending_plan: state.plan } } : DATA[name]) }),
  });
  await sleep(60);
  const details = () => workCardOf(page).querySelector("details.plan-details");
  details().open = true;
  details().dispatchEvent(new page.dom.window.Event("toggle"));
  await page.dom.window.eval("refresh()");
  await sleep(40);
  assert.strictEqual(details().open, true);
  state.plan = { ...PLAN, revision: 3 };
  await page.dom.window.eval("refresh()");
  await sleep(40);
  assert.strictEqual(details().open, false);
});

test("plan text is never treated as markup, and an older agent shows no details", async () => {
  const hostile = await openPage("/coding", codingWork({ pending_plan: { ...PLAN, summary: "<img src=x onerror=alert(1)>", steps: ["<b>bold</b>"] } }));
  await sleep(60);
  assert.strictEqual(workCardOf(hostile).querySelector("img"), null);
  assert.strictEqual(workCardOf(hostile).querySelector("ol li").textContent, "<b>bold</b>");
  const old = await openPage("/coding", codingWork({ pending_plan: { id: "p", feature: "add login", revision: 2, approved: false } }));
  await sleep(60);
  assert.strictEqual(workCardOf(old).querySelector(".plan-details"), null);
  assert.deepStrictEqual(workButtons(old), ["Approve", "Revise", "Cancel"]);
});

// ---------------------------------------------------------------- revise the plan

test("Revise opens a note field; the note is sent to /discuss after a confirmation", async () => {
  const page = await openPage("/coding", codingWork({ pending_plan: PLAN }, queuedPost));
  await sleep(60);
  assert.strictEqual(workCardOf(page).querySelector("textarea"), null);
  buttonNamed(page, "Revise").click();
  await sleep(40);
  assert.deepStrictEqual(workButtons(page), ["Approve", "Close note", "Cancel", "Send note"]);
  const asked = confirmWith(page, true);
  buttonNamed(page, "Send note").click();
  assert.match(page.text("alert"), /Write what should change in the plan first/);
  assert.strictEqual(asked.length, 0);
  typeDraft(page, " use  sqlite\ninstead ");
  const send = buttonNamed(page, "Send note");
  send.click();
  send.click();  // double tap
  await sleep(60);
  assert.strictEqual(asked.length, 1);
  assert.match(asked[0], /Revise the plan with this note\? This uses AI tokens/);
  assert.deepStrictEqual(page.bodies, [{ action: "discuss_plan", args: { text: "use sqlite instead" } }]);
});

test("the note survives refreshes and closes only when the agent accepts it", async () => {
  const state = { actions: [], sent: 0 };
  const page = await openPage("/coding", {
    latencyMs: 10,
    respond: async (name) => ({ ok: true, status: 200,
      json: async () => (name === "coding" ? { ...CODING, snapshot: { ...CODING.snapshot, pending_plan: PLAN, setup: { ...SETUP, actions: state.actions } } } : DATA[name]) }),
    onPost: async () => ({ ok: true, status: 202, json: async () => ({ id: `abcd123${++state.sent}` }) }),
  });
  await sleep(60);
  buttonNamed(page, "Revise").click();
  await sleep(40);
  typeDraft(page, "smaller steps");
  confirmWith(page, true);
  buttonNamed(page, "Send note").click();
  await sleep(60);
  state.actions = [{ id: "abcd1231", action: "discuss_plan", status: "failed", message: "The plan is already being revised." }];
  await page.dom.window.eval("refresh()");
  await sleep(40);
  await page.dom.window.eval("refresh()");
  await sleep(40);
  assert.match(page.text("alert"), /already being revised/);
  assert.strictEqual(workCardOf(page).querySelector("textarea").value, "smaller steps");
  buttonNamed(page, "Send note").click();
  await sleep(60);
  state.actions = [{ id: "abcd1232", action: "discuss_plan", status: "done", message: "Revising plan with Claude..." }];
  await page.dom.window.eval("refresh()");
  await sleep(40);
  await page.dom.window.eval("refresh()");
  await sleep(40);
  assert.strictEqual(workCardOf(page).querySelector("textarea"), null);
  assert.match(page.text("alert"), /Revising plan with Claude\.\.\. The new revision will arrive in the bot chat\./);
});

// ---------------------------------------------------------------- bugfix questions

const BUGFIX = { awaiting_bugfix_answer: true, bugfix_questions: { bug: "app crashes on start", questions: "1. Which screen?\n2. Which Android version?" } };

test("bugfix questions are shown with an answer field; the answer goes to /answer", async () => {
  const page = await openPage("/coding", codingWork(BUGFIX, queuedPost));
  await sleep(60);
  const card = workCardOf(page);
  assert.match(card.textContent, /Bugfixneeds more detailapp crashes on startQuestions1\. Which screen\?/);
  assert.strictEqual(card.querySelector(".bugfix-questions").textContent, BUGFIX.bugfix_questions.questions);
  assert.deepStrictEqual(workButtons(page), ["Send answer", "Cancel"]);
  const asked = confirmWith(page, true);
  buttonNamed(page, "Send answer").click();
  assert.match(page.text("alert"), /Write your answer first/);
  typeDraft(page, "home screen,\nAndroid 14");
  const send = buttonNamed(page, "Send answer");
  send.click();
  send.click();  // double tap
  await sleep(60);
  assert.strictEqual(asked.length, 1);
  assert.deepStrictEqual(page.bodies, [{ action: "answer_bugfix", args: { text: "home screen, Android 14" } }]);
});

test("questions are plain text, and an agent without them still points to the chat", async () => {
  const hostile = await openPage("/coding", codingWork({ awaiting_bugfix_answer: true, bugfix_questions: { bug: "<i>x</i>", questions: "<img src=x onerror=alert(1)>" } }));
  await sleep(60);
  assert.strictEqual(workCardOf(hostile).querySelector("img, i"), null);
  const old = await openPage("/coding", codingWork({ awaiting_bugfix_answer: true, bugfix_questions: null }));
  await sleep(60);
  assert.match(workCardOf(old).textContent, /Answer in the bot chat with \/answer\./);
  assert.strictEqual(workCardOf(old).querySelector("textarea"), null);
});

// ---------------------------------------------------------------- thinking state

const thinkingFor = (kind, seconds = 75) => ({ kind, about: "alerts from the ops bot", started_at: Date.now() / 1000 - seconds });

test("a new plan being written replaces the empty form with a progress row", async () => {
  const page = await openPage("/coding", codingWork({ thinking: thinkingFor("plan") }));
  await sleep(60);
  const card = workCardOf(page);
  assert.strictEqual(card.querySelector(".thinking-row").getAttribute("role"), "status");
  assert.match(card.textContent, /Planning… 1m.*alerts from the ops botThe result will arrive in the bot chat and here\./);
  assert.strictEqual(card.querySelector("textarea"), null);
  assert.deepStrictEqual(workButtons(page), []);
});

test("while a plan is revised it stays visible but every button waits", async () => {
  const page = await openPage("/coding", codingWork({ pending_plan: PLAN, thinking: thinkingFor("revise") }));
  await sleep(60);
  const card = workCardOf(page);
  assert.match(card.textContent, /Revising the plan…/);
  assert.ok(card.querySelector(".plan-summary"));
  const buttons = [...card.querySelectorAll("button")];
  assert.deepStrictEqual(buttons.map((b) => b.textContent), ["Approve", "Revise", "Cancel"]);
  assert.ok(buttons.every((b) => b.disabled));
});

test("an answer being checked keeps the questions and locks the answer field", async () => {
  const page = await openPage("/coding", codingWork({ ...BUGFIX, thinking: thinkingFor("answer", 5) }));
  await sleep(60);
  const card = workCardOf(page);
  assert.match(card.textContent, /Checking your answer… /);
  assert.strictEqual(card.querySelector("textarea").disabled, true);
  assert.ok([...card.querySelectorAll("button")].every((b) => b.disabled));
});

test("when thinking ends the buttons come back, and an older agent shows no progress row", async () => {
  const state = { thinking: thinkingFor("plan") };
  const page = await openPage("/coding", {
    latencyMs: 10,
    respond: async (name) => ({ ok: true, status: 200,
      json: async () => (name === "coding" ? { ...CODING, snapshot: { ...CODING.snapshot, thinking: state.thinking } } : DATA[name]) }),
  });
  await sleep(60);
  assert.deepStrictEqual(workButtons(page), []);
  state.thinking = undefined;
  await page.dom.window.eval("refresh()");
  await sleep(40);
  assert.strictEqual(workCardOf(page).querySelector(".thinking-row"), null);
  assert.deepStrictEqual(workButtons(page), ["Plan", "Implement", "Bugfix"]);
  assert.ok([...workCardOf(page).querySelectorAll("button")].every((b) => !b.disabled));
});

// ---------------------------------------------------------------- restored disk report

test("a disk report restored after a restart says how old it is", async () => {
  const old = await openPage("/ops", opsServer({ cleanup: { ...OPS.cleanup, report_at: Date.now() / 1000 - 3 * 3600 } }));
  await sleep(60);
  assert.match(old.text("view"), /Measured 3h 0m ago; measuring again…/);
  const fresh = await openPage("/ops", opsServer({ cleanup: { ...OPS.cleanup, report_at: Date.now() / 1000 - 60 } }));
  await sleep(60);
  assert.doesNotMatch(fresh.text("view"), /Measured/);
});

// ---------------------------------------------------------------- tasks

const TASKS_LIST = [
  { id: "aaaa0001", title: "backup the system", repo: "ai-ops-agent", todo: "my_ai_agents:t1", stage: "planned", plan_revision: 2, plan_approved: false, branch: "feature/backup", note: null, pr_url: null },
  { id: "aaaa0002", title: "open PRs list", repo: "ai-dashboard", todo: null, stage: "implementing", branch: "feature/open-prs", note: null, pr_url: null },
  { id: "aaaa0003", title: "token stats", repo: "ai-coding-agent", todo: null, stage: "pr", branch: "feature/tokens", note: null, pr_url: "https://github.com/o/r/pull/41" },
  { id: "aaaa0004", title: "improve ui", repo: "ai-dashboard", todo: null, stage: "todo", branch: null, note: "another request is being planned", pr_url: null },
];
const TASK_SETUP = { ...SETUP, projects: [
  { name: "ai-dashboard", repository: "o/ai-dashboard", active: true },
  { name: "ai-ops-agent", repository: "o/ai-ops-agent", active: false },
] };
const tasksServer = (state, extra = {}) => ({
  latencyMs: 10,
  respond: async (name) => ({ ok: true, status: 200, json: async () => {
    if (name === "coding") return { ...CODING, snapshot: { ...CODING.snapshot, tasks: state.tasks, setup: { ...TASK_SETUP, actions: state.actions || [] } } };
    if (name === "pm") return { ...PM, editing: { ok: true, workspace: TASKS } };
    return DATA[name];
  } }),
  onPost: async () => ({ ok: true, status: 202, json: async () => ({ id: `beef000${++state.sent}` }) }),
  ...extra,
});
const taskRows = (page) => [...page.doc.querySelectorAll("article.task")];
const taskStatuses = (page) => taskRows(page).map((row) => row.querySelector(".task-status").textContent);

test("Tasks lists active work newest first, with a status, meta and the right buttons", async () => {
  const page = await openPage("/tasks", tasksServer({ tasks: TASKS_LIST, sent: 0 }));
  await sleep(60);
  assert.strictEqual(page.state().title, "Tasks");
  assert.match(page.text("subtitle"), /^4 tasks · 1 needs you · planner codex$/);
  assert.deepStrictEqual(taskStatuses(page), ["To do", "Implementing", "Needs approval"]);
  const [todo, implementing, planned] = taskRows(page);
  assert.match(planned.textContent, /ai-ops-agent · plan revision 2 · from todo my_ai_agents/);
  assert.deepStrictEqual([...planned.querySelectorAll("button")].map((b) => b.textContent), ["Open plan"]);
  assert.strictEqual(implementing.querySelector("button"), null);
  assert.match(todo.textContent, /another request is being planned/);
  assert.deepStrictEqual([...todo.querySelectorAll("button")].map((b) => b.textContent), ["Start planning", "Remove"]);
  buttonNamed(page, "Finished 1").click();
  await sleep(40);
  assert.deepStrictEqual(taskStatuses(page), ["PR open"]);
  assert.ok(taskRows(page)[0].querySelector("a"));
});

test("Start planning and Remove ask first and send only the task id", async () => {
  const state = { tasks: TASKS_LIST, sent: 0 };
  const page = await openPage("/tasks", tasksServer(state));
  await sleep(60);
  let asked = confirmWith(page, false);
  buttonNamed(page, "Start planning").click();
  await sleep(30);
  assert.match(asked[0], /Plan "improve ui" in ai-dashboard with Codex\? This uses AI tokens\./);
  assert.deepStrictEqual(page.posts, []);
  asked = confirmWith(page, true);
  buttonNamed(page, "Remove").click();
  await sleep(60);
  assert.match(asked[0], /Remove the task "improve ui"\? Its todo stays as it is\./);
  assert.deepStrictEqual(page.bodies, [{ action: "remove_task", args: { task: "aaaa0004" } }]);
});

test("A queued task says it starts next and can be unqueued without a prompt", async () => {
  const queued = { ...TASKS_LIST.find((task) => task.stage === "todo"), queued: true, note: "starts when the agent is free; now a task is running" };
  const state = { tasks: [queued], sent: 0 };
  const page = await openPage("/tasks", tasksServer(state));
  await sleep(60);
  assert.deepStrictEqual(taskStatuses(page), ["Starts next"]);
  const [row] = taskRows(page);
  assert.match(row.textContent, /starts when the agent is free; now a task is running/);
  assert.strictEqual(buttonNamed(page, "Start planning"), undefined);
  buttonNamed(page, "Don't start").click();
  await sleep(60);
  assert.deepStrictEqual(page.bodies, [{ action: "cancel_start", args: { task: queued.id } }]);
});

test("Make task in a todo opens a repository choice in Tasks and sends the todo reference", async () => {
  const state = { tasks: [], sent: 0, actions: [] };
  const page = await openPage("/pm", tasksServer(state));
  await sleep(70);
  buttonNamed(page, "Normal task").click();
  buttonNamed(page, "Make task").click();
  await sleep(70);
  assert.strictEqual(page.dom.window.location.pathname, "/tasks");
  const sheet = [...page.doc.querySelectorAll("main section")].find((node) => node.querySelector("h2").textContent === "Make a task");
  assert.strictEqual(sheet.querySelector(".plan-summary").textContent, "Normal task");
  const checked = sheet.querySelector('input[type="radio"]:checked');
  assert.strictEqual(checked.value, "ai-dashboard");  // the active project by default
  sheet.querySelector('input[value="ai-ops-agent"]').click();
  const asked = confirmWith(page, true);
  buttonNamed(page, "Make task and plan").click();
  await sleep(60);
  assert.match(asked[0], /Make a task in ai-ops-agent and start planning it with Codex\?/);
  assert.deepStrictEqual(page.bodies, [{ action: "create_task", args: { repo: "ai-ops-agent", text: "Normal task", todo: `app:${"b".repeat(32)}`, images: "" } }]);
  state.actions = [{ id: "beef0001", action: "create_task", status: "done", message: "Task added as To do: a plan is waiting for approval or confirmation." }];
  await page.dom.window.eval("refresh()");
  await sleep(40);
  await page.dom.window.eval("refresh()");
  await sleep(40);
  assert.strictEqual([...page.doc.querySelectorAll("main section h2")].some((h) => h.textContent === "Make a task"), false);
  assert.match(page.text("alert"), /Task added as To do/);
});

test("Make task previews the feature handoff together with the todo", async () => {
  const page = await openPage("/pm", tasksServer({ tasks: [], sent: 0 }));
  await sleep(70);
  page.dom.window.eval('pmUi.workspace = JSON.parse(JSON.stringify(pmUi.workspace)); pmUi.workspace.items.find(item => item.text === "Normal task").planning_context = "Feature handoff [Routing]: PR 12 merged"');
  buttonNamed(page, "Normal task").click();
  buttonNamed(page, "Make task").click();
  await sleep(70);
  assert.match(page.doc.querySelector(".plan-summary").textContent, /Normal task\s+Feature handoff \[Routing\]: PR 12 merged/);
});

test("a done todo offers no Make task; an agent without tasks says to update it", async () => {
  const page = await openPage("/pm", tasksServer({ tasks: [], sent: 0 }));
  await sleep(70);
  buttonNamed(page, "Done 1").click();
  buttonNamed(page, "Completed task").click();
  assert.strictEqual(buttonNamed(page, "Make task"), undefined);
  const old = await openPage("/tasks", { latencyMs: 10, respond: async (name) => ({ ok: true, status: 200, json: async () => DATA[name] }) });
  await sleep(60);
  assert.match(old.text("view"), /Update the coding agent to keep tasks here\./);
});

test("the launcher links to Tasks with how many need you", async () => {
  const page = await openPage("/", { latencyMs: 10, respond: async (name) => ({ ok: true, status: 200,
    json: async () => (name === "launcher" ? { ...LAUNCHER, tasks: { active: 3, needs_you: 1, total: 5 } } : DATA[name]) }) });
  await sleep(60);
  const link = [...page.doc.querySelectorAll("a.nav-row")].find((node) => /Tasks/.test(node.textContent));
  assert.match(link.textContent, /Tasks3 active · 1 needs you/);
  link.click();
  await sleep(60);
  assert.strictEqual(page.dom.window.location.pathname, "/tasks");
  page.back.handler();
  await sleep(60);
  assert.strictEqual(page.dom.window.location.pathname, "/");
});

test("a merged task shows Done with when it was merged, under Finished", async () => {
  const merged = { id: "aaaa0005", title: "fetch timeouts", repo: "ai-dashboard", todo: null, stage: "done", branch: "feature/timeouts",
    note: null, pr_url: "https://github.com/o/r/pull/9", merged_at: Date.now() / 1000 - 7200 };
  const page = await openPage("/tasks", tasksServer({ tasks: [...TASKS_LIST, merged], sent: 0 }));
  await sleep(60);
  assert.strictEqual(buttonNamed(page, "Finished 2").getAttribute("aria-pressed"), "false");
  buttonNamed(page, "Finished 2").click();
  await sleep(40);
  assert.deepStrictEqual(taskStatuses(page), ["Done", "PR open"]);
  assert.match(taskRows(page)[0].textContent, /ai-dashboard · feature\/timeouts · merged 2h 0m ago/);
  assert.deepStrictEqual([...taskRows(page)[0].querySelectorAll("button")].map((b) => b.textContent), ["Remove"]);
});

test("a done task becomes Deployed from the dashboard's deployment data, and shows its closed todo", async () => {
  const done = { id: "aaaa0006", title: "fetch timeouts", repo: "ai-dashboard", todo: "my_ai_agents:t6", stage: "done", branch: "feature/timeouts", note: null, pr_url: null, merged_at: Date.now() / 1000 - 7200 };
  const app = { id: "aaaa0007", title: "app tweak", repo: "com.randrgames.channelcast", todo: null, stage: "done", branch: "feature/x", note: null, pr_url: null, merged_at: Date.now() / 1000 - 60 };
  const waiting = { ...done, id: "aaaa0008", title: "waiting one" };
  const progress = { deployed: { aaaa0006: Date.now() / 1000 - 3600 }, deployable: ["ai-dashboard"], closed: ["aaaa0006"] };
  const page = await openPage("/tasks", { latencyMs: 10, respond: async (name) => ({ ok: true, status: 200,
    json: async () => (name === "coding" ? { ...CODING, task_progress: progress, snapshot: { ...CODING.snapshot, tasks: [done, app, waiting], setup: TASK_SETUP } } : DATA[name]) }) });
  await sleep(60);
  buttonNamed(page, "All").click();
  await sleep(40);
  assert.deepStrictEqual(taskStatuses(page), ["Done", "Done", "Deployed"]);
  const [waitingRow, appRow, deployedRow] = taskRows(page);
  assert.match(deployedRow.textContent, /deployed 1h 0m ago · todo closed/);
  assert.match(waitingRow.textContent, /merged 2h 0m ago · waiting for a deployment/);
  assert.match(appRow.textContent, /no deployment for this repo/);
});

test("a todo with a task shows the task's status, which opens Tasks", async () => {
  const badges = { [`app:${"b".repeat(32)}`]: "implementing", [`other:${"a".repeat(32)}`]: "deployed" };
  const state = { tasks: TASKS_LIST, sent: 0 };
  const page = await openPage("/pm", { latencyMs: 10, respond: async (name) => ({ ok: true, status: 200, json: async () => {
    if (name === "pm") return { ...PM, task_badges: badges, editing: { ok: true, workspace: TASKS } };
    if (name === "coding") return { ...CODING, snapshot: { ...CODING.snapshot, tasks: state.tasks, setup: TASK_SETUP } };
    return DATA[name];
  } }) });
  await sleep(70);
  const rows = [...page.doc.querySelectorAll(".pm-task")];
  const badge = rows[1].querySelector(".pm-task-badge");
  assert.strictEqual(badge.textContent, "Task: Implementing");
  assert.strictEqual(badge.dataset.tone, "progress");
  assert.strictEqual(rows[0].querySelector(".pm-task-badge"), null);  // a badge from another project does not leak in
  badge.click();
  await sleep(70);
  assert.strictEqual(page.dom.window.location.pathname, "/tasks");
});

test("Deployments offer changes and allow retrying a failed deployment at the same commit", async () => {
  const targets = [
    { name: "ai-pm-agent", status: "healthy", current: { commit: "a".repeat(40), version: "v1" }, previous: null, latest: "a".repeat(40), latest_error: null },
    { name: "ai-ops-agent", status: "healthy", current: { commit: "b".repeat(40), version: "v1" }, previous: null, latest: "c".repeat(40), latest_error: null },
    { name: "ai-dashboard", status: "healthy", current: { commit: "d".repeat(40), version: "v1" }, previous: null, latest: null, latest_error: "Could not check GitHub" },
    { name: "home-proxy-gateway", status: "failed", current: { commit: "e".repeat(40), ref: "main" }, latest: "e".repeat(40) },
  ];
  const page = await openPage("/ops", { respond: opsDeployments({ ok: true, targets }) });
  await sleep(60);
  const items = [...page.doc.querySelectorAll("details.deploy-item")];
  assert.strictEqual(items[0].querySelector("button.deploy-button"), null);
  assert.match(items[0].textContent, /Up to date with main\./);
  assert.strictEqual(items[1].querySelector("button.deploy-button").textContent, "Deploy latest main · ccccccc");
  assert.strictEqual(items[2].querySelector("button.deploy-button").textContent, "Deploy latest main");
  assert.strictEqual(items[3].querySelector("button.deploy-button").textContent, "Retry deployment · eeeeeee");
  assert.match(page.doc.querySelector("main").textContent, /Could not check GitHub; deploying may change nothing\./);
});

test("limit readings whose window has reset no longer look like current usage", async () => {
  const page = await openPage("/coding", { latencyMs: 10 });
  await sleep(60);
  const now = Date.now() / 1000;
  const iso = (seconds) => new Date(seconds * 1000).toISOString().replace(/\.\d+Z$/, "Z");
  const limits = {
    codex: { status: "ok", checked_at: now - 300, windows: [
      { bucket: "codex", remaining_percent: 8, window_minutes: 300, resets_at: now - 60 },
      { bucket: "codex", remaining_percent: 59, window_minutes: 10080, resets_at: now + 86400 },
    ] },
    claude: { status: "ok", checked_at: now - 120, windows: [
      { bucket: "Requests", remaining: 9999, limit: 10000, reset: iso(now - 90) },
      { bucket: "Output tokens", remaining: 1500000, limit: 2000000, reset: iso(now + 30) },
    ] },
  };
  page.dom.window.eval(`document.getElementById("view").replaceChildren(limitsCard(${JSON.stringify(limits)}))`);
  const text = page.text("view");
  assert.match(text, /codex · 5-hourreset since this reading/);
  assert.doesNotMatch(text, /8% remaining/);
  assert.match(text, /59% remaining/);
  assert.strictEqual(page.doc.querySelectorAll("progress").length, 1);  // no meter for the expired window
  assert.match(text, /Per-minute rate limits from the last API call, not spending/);
  assert.match(text, /Requestsfull \(10000 per minute\)/);
  assert.match(text, /Output tokens1500000\/2000000 remainingResets at /);
  assert.doesNotMatch(text, /\d{4}-\d\d-\d\dT/);  // no raw ISO times
});

test("a run that ended unseen shows Run ended, not PR open", async () => {
  const ended = { id: "aaaa0009", title: "split server.py", repo: "ai-dashboard", todo: "my_ai_agents:t9", stage: "ended",
    branch: "feature/refactor-oversized", note: "run finished; checking GitHub for a pull request", pr_url: null };
  const page = await openPage("/tasks", tasksServer({ tasks: [ended], sent: 0 }));
  await sleep(60);
  assert.deepStrictEqual(taskStatuses(page), ["Run ended"]);
  assert.match(taskRows(page)[0].textContent, /checking GitHub for a pull request/);
  const remove = taskRows(page)[0].querySelector("button");
  assert.strictEqual(remove.textContent, "Remove");
  const asked = confirmWith(page, true);
  remove.click();
  await sleep(60);
  assert.match(asked[0], /Remove the task "split server.py"/);
  assert.deepStrictEqual(page.bodies, [{ action: "remove_task", args: { task: ended.id } }]);
});

// ---------------------------------------------------------------- worker

const WORKER = { enabled: false, max_runs: 3, reserve: 30, runs_today: 0, failures: 0, status: "off", current_task: null };
const workerPage = (worker, extra = {}) => tasksServer({ tasks: TASKS_LIST, sent: 0, worker }, extra);
const workerCardOf = (page) => [...page.doc.querySelectorAll("main section")].find((node) => node.querySelector("h2").textContent === "Worker");

test("the Worker card shows on/off, what it does and today's runs", async () => {
  const state = { tasks: TASKS_LIST, sent: 0 };
  const page = await openPage("/tasks", { latencyMs: 10, respond: async (name) => ({ ok: true, status: 200,
    json: async () => (name === "coding" ? { ...CODING, snapshot: { ...CODING.snapshot, tasks: state.tasks, setup: TASK_SETUP,
      worker: { ...WORKER, enabled: true, runs_today: 1, failures: 1, status: "waiting for your approval: backup the system" } } } : DATA[name]) }) });
  await sleep(60);
  const text = workerCardOf(page).textContent;
  assert.match(text, /On1 of 3 runs today/);
  assert.match(text, /waiting for your approval: backup the system/);
  assert.match(text, /1 failed task\(s\) in a row; it stops after 3\./);
  assert.ok(buttonNamed(page, "Switch off"));
});

test("switching the worker on asks first and sends only on/off", async () => {
  const state = { tasks: [], sent: 0 };
  const page = await openPage("/tasks", { latencyMs: 10, respond: async (name) => ({ ok: true, status: 200,
    json: async () => (name === "coding" ? { ...CODING, snapshot: { ...CODING.snapshot, tasks: state.tasks, setup: TASK_SETUP, worker: WORKER } } : DATA[name]) }),
    onPost: async () => ({ ok: true, status: 202, json: async () => ({ id: "beef0001" }) }) });
  await sleep(60);
  const asked = confirmWith(page, true);
  buttonNamed(page, "Switch on").click();
  await sleep(60);
  assert.match(asked[0], /Switch the worker on\? It plans To do tasks by itself/);
  assert.deepStrictEqual(page.bodies, [{ action: "worker_switch", args: { value: "on" } }]);
});

test("the budget is changed with two choices and saved explicitly", async () => {
  const page = await openPage("/tasks", { latencyMs: 10, respond: async (name) => ({ ok: true, status: 200,
    json: async () => (name === "coding" ? { ...CODING, snapshot: { ...CODING.snapshot, tasks: [], setup: TASK_SETUP, worker: WORKER } } : DATA[name]) }),
    onPost: async () => ({ ok: true, status: 202, json: async () => ({ id: "beef0002" }) }) });
  await sleep(60);
  assert.strictEqual(buttonNamed(page, "Save budget"), undefined);
  selectValue(page, fieldSelect(page, "Runs per day"), "0");
  await sleep(40);
  selectValue(page, fieldSelect(page, "Keep for me (Codex)"), "15");
  await sleep(40);
  assert.strictEqual(fieldSelect(page, "Runs per day").selectedOptions[0].textContent, "No cap");
  buttonNamed(page, "Save budget").click();
  await sleep(60);
  assert.deepStrictEqual(page.bodies, [{ action: "worker_settings", args: { max_runs: "0", reserve: "15" } }]);
});

test("the worker shows a tool that is out, and switching tools sends auto/fixed", async () => {
  const worker = { ...WORKER, enabled: true, auto_tool: true, out_until: { claude: Date.now() / 1000 + 3600 },
    status: "planning improve ui with codex (claude hit its usage limit; out until 18:11)" };
  const page = await openPage("/tasks", { latencyMs: 10, respond: async (name) => ({ ok: true, status: 200,
    json: async () => (name === "coding" ? { ...CODING, snapshot: { ...CODING.snapshot, tasks: [], setup: TASK_SETUP, worker } } : DATA[name]) }),
    onPost: async () => ({ ok: true, status: 202, json: async () => ({ id: "beef0003" }) }) });
  await sleep(60);
  const card = workerCardOf(page);
  assert.match(card.textContent, /Claudeout until \d\d:\d\d/);
  assert.match(card.textContent, /Uses the other tool when one has no room/);
  const box = card.querySelector(".worker-tools input");
  assert.strictEqual(box.checked, true);
  box.checked = false;
  box.dispatchEvent(new page.dom.window.Event("change", { bubbles: true }));
  await sleep(60);
  assert.deepStrictEqual(page.bodies, [{ action: "worker_tools", args: { value: "fixed" } }]);
});

test("a proposed task shows its log lines and is accepted or dismissed", async () => {
  const proposal = { id: "0a1b2c3d", title: "Fix error in ai-ops-agent: KeyError <id>", repo: "ai-ops-agent", stage: "proposed",
    source: "logs", evidence: ["KeyError: 'host'"], note: "seen 4\u00d7 in 24 h in ai-ops-agent" };
  const page = await openPage("/tasks", { latencyMs: 10, respond: async (name) => ({ ok: true, status: 200,
    json: async () => (name === "coding" ? { ...CODING, snapshot: { ...CODING.snapshot, tasks: [proposal], setup: TASK_SETUP, worker: WORKER } } : DATA[name]) }),
    onPost: async () => ({ ok: true, status: 202, json: async () => ({ id: `beef00${page.bodies.length + 10}` }) }) });
  await sleep(60);
  const row = page.doc.querySelector(".task");
  assert.match(row.textContent, /Proposed/);
  assert.match(row.querySelector(".task-evidence").textContent, /KeyError: 'host'/);
  assert.strictEqual(buttonNamed(page, "Start planning"), undefined);
  buttonNamed(page, "Accept").click();
  await sleep(60);
  assert.deepStrictEqual(page.bodies, [{ action: "accept_task", args: { task: "0a1b2c3d" } }]);
});

test("dismissing a proposal asks first", async () => {
  const proposal = { id: "0a1b2c3d", title: "Fix error", repo: "ai-ops-agent", stage: "proposed", evidence: [] };
  const page = await openPage("/tasks", { latencyMs: 10, respond: async (name) => ({ ok: true, status: 200,
    json: async () => (name === "coding" ? { ...CODING, snapshot: { ...CODING.snapshot, tasks: [proposal], setup: TASK_SETUP, worker: WORKER } } : DATA[name]) }),
    onPost: async () => ({ ok: true, status: 202, json: async () => ({ id: "beef0021" }) }) });
  await sleep(60);
  const asked = confirmWith(page, true);
  buttonNamed(page, "Dismiss").click();
  await sleep(60);
  assert.match(asked[0], /won't be proposed again for 30 days/);
  assert.deepStrictEqual(page.bodies, [{ action: "dismiss_task", args: { task: "0a1b2c3d" } }]);
});

test("Scan logs now sends the scan request", async () => {
  const page = await openPage("/tasks", { latencyMs: 10, respond: async (name) => ({ ok: true, status: 200,
    json: async () => (name === "coding" ? { ...CODING, snapshot: { ...CODING.snapshot, tasks: [], setup: TASK_SETUP, worker: WORKER } } : DATA[name]) }),
    onPost: async () => ({ ok: true, status: 202, json: async () => ({ id: "beef0022" }) }) });
  await sleep(60);
  buttonNamed(page, "Scan logs now").click();
  await sleep(60);
  assert.deepStrictEqual(page.bodies, [{ action: "worker_scan", args: {} }]);
});

test("the Worker card shows the last 7 days and the latest steps", async () => {
  const now = Date.now() / 1000;
  const stats = [{ day: "2026-10-13", planned: 1, pr: 2, failed: 1, limit: 0, tools: { codex: 3, claude: 1 } },
    ...Array.from({ length: 6 }, (_, i) => ({ day: `2026-10-0${i + 1}`, planned: 0, pr: 0, failed: 0, limit: 0, tools: {} }))];
  const recent = [{ at: now - 60, title: "add login", outcome: "pr", tool: "claude", phase: "running" }];
  const page = await openPage("/tasks", { latencyMs: 10, respond: async (name) => ({ ok: true, status: 200,
    json: async () => (name === "coding" ? { ...CODING, snapshot: { ...CODING.snapshot, tasks: [], setup: TASK_SETUP, worker: { ...WORKER, stats, recent } } } : DATA[name]) }) });
  await sleep(60);
  const text = workerCardOf(page).textContent;
  assert.match(text, /Last 7 days/);
  assert.match(text, /Today1 planned · 2 PRs · 1 failed \(codex 3, claude 1\)/);
  assert.doesNotMatch(text, /Yesterday/);
  assert.match(text, /\d\d:\d\d( [AP]M)? add login — PR opened with claude/);
});

test("the Coding window says what the worker does and waits while it starts planning", async () => {
  const worker = { ...WORKER, enabled: true, status: "planning add login with codex", current_phase: "planning" };
  const page = await openPage("/coding", { latencyMs: 10, respond: async (name) => ({ ok: true, status: 200,
    json: async () => (name === "coding" ? { ...CODING, snapshot: { ...CODING.snapshot, worker } } : DATA[name]) }) });
  await sleep(60);
  const work = [...page.doc.querySelectorAll("main section")].find((node) => node.querySelector("h2").textContent === "Work");
  assert.match(work.textContent, /Workerplanning add login with codex · Open Tasks/);
  for (const name of ["Plan", "Implement", "Bugfix"]) {
    const button = buttonNamed(page, name);
    if (button) assert.strictEqual(button.disabled, true);
  }
  buttonNamed(page, "Open Tasks").click();
  await sleep(60);
  assert.match(page.doc.querySelector("h1").textContent, /Tasks/);
});

test("a plan for several repositories lists them in order with what approving runs", async () => {
  const plan = { ...PLAN, repositories: [{ name: "ai-pm-agent", changes: "move op in task_cli" }, { name: "ai-dashboard", changes: "drag the PM list" }],
    repository_note: "Approving runs only ai-pm-agent; ai-dashboard need their own task, in the order above." };
  const page = await openPage("/coding", codingWork({ pending_plan: plan }));
  await sleep(60);
  const card = workCardOf(page);
  assert.deepStrictEqual([...card.querySelectorAll(".plan-repositories li")].map((n) => n.textContent),
    ["ai-pm-agent — move op in task_cli", "ai-dashboard — drag the PM list"]);
  assert.match(card.querySelector(".plan-repository-note").textContent, /Approving runs only ai-pm-agent/);
});

test("a one-repository plan shows no repository list", async () => {
  const plan = { ...PLAN, repositories: [{ name: "ai-pm-agent", changes: "x" }], repository_note: "" };
  const page = await openPage("/coding", codingWork({ pending_plan: plan }));
  await sleep(60);
  assert.strictEqual(workCardOf(page).querySelector(".plan-repositories"), null);
});

test("a plan for other repositories offers Split instead of Approve and sends split_plan", async () => {
  const plan = { ...PLAN, repositories: [{ name: "ai-pm-agent", changes: "move op" }, { name: "ai-dashboard", changes: "drag" }],
    repository_note: "This plan does not change ai-coding-agent." };
  const page = await openPage("/coding", codingWork({ pending_plan: plan, project: { name: "ai-coding-agent", repository: "o/c", branch: "main" } },
    { onPost: async () => ({ ok: true, status: 202, json: async () => ({ id: "beef0031" }) }) }));
  await sleep(60);
  assert.deepStrictEqual(workButtons(page), ["Split into tasks", "Revise", "Cancel"]);
  const asked = confirmWith(page, true);
  buttonNamed(page, "Split into tasks").click();
  await sleep(60);
  assert.match(asked[0], /one task per repository/);
  assert.deepStrictEqual(page.bodies, [{ action: "split_plan", args: {} }]);
});

test("a multi-repository plan that includes the active project offers Approve and Split", async () => {
  const plan = { ...PLAN, repositories: [{ name: "ai-pm-agent", changes: "move op" }, { name: "ai-dashboard", changes: "drag" }] };
  const page = await openPage("/coding", codingWork({ pending_plan: plan, project: { name: "ai-pm-agent", repository: "o/p", branch: "main" } }));
  await sleep(60);
  assert.deepStrictEqual(workButtons(page), ["Approve", "Split into tasks", "Revise", "Cancel"]);
});

test("a waiting part offers a prerequisite check while keeping its Waiting status", async () => {
  const tasks = [{ id: "0a1b2c3d", title: "drag todos (ai-dashboard, part 2/2)", repo: "ai-dashboard", stage: "todo",
    part: 2, parts: 2, waiting_for: "drag todos (ai-pm-agent, part 1/2)" }];
  const page = await openPage("/tasks", { latencyMs: 10, respond: async (name) => ({ ok: true, status: 200,
    json: async () => (name === "coding" ? { ...CODING, snapshot: { ...CODING.snapshot, tasks, setup: TASK_SETUP } } : DATA[name]) }) });
  await sleep(60);
  const row = page.doc.querySelector(".task");
  assert.strictEqual(row.querySelector(".task-status").textContent, "Waiting");
  assert.match(row.textContent, /starts after: drag todos \(ai-pm-agent, part 1\/2\)/);
  assert.strictEqual(buttonNamed(page, "Start planning"), undefined);
  assert.ok(buttonNamed(page, "Check & start"));
  assert.equal(page.bodies.length, 0);
});

test("a plan for one other repository offers Move to it instead of Approve", async () => {
  const plan = { ...PLAN, repositories: [{ name: "ai-dashboard", changes: "logs scroll" }],
    repository_note: "This plan is for ai-dashboard, not ai-coding-agent, the active project." };
  const page = await openPage("/coding", codingWork({ pending_plan: plan, project: { name: "ai-coding-agent", repository: "o/c", branch: "main" } },
    { onPost: async () => ({ ok: true, status: 202, json: async () => ({ id: "beef0041" }) }) }));
  await sleep(60);
  assert.deepStrictEqual(workButtons(page), ["Move to ai-dashboard", "Revise", "Cancel"]);
  const asked = confirmWith(page, true);
  buttonNamed(page, "Move to ai-dashboard").click();
  await sleep(60);
  assert.match(asked[0], /To do task is made there/);
  assert.deepStrictEqual(page.bodies, [{ action: "split_plan", args: {} }]);
});

test("a confirmation for a long task title fits Telegram's 256-character popup", async () => {
  const title = "improve coding logs view, it jumps to the window top every time it updates ".repeat(5).trim();
  const tasks = [{ id: "0a1b2c3d", title, repo: "ai-dashboard", stage: "todo" }];
  const page = await openPage("/tasks", { latencyMs: 10, respond: async (name) => ({ ok: true, status: 200,
    json: async () => (name === "coding" ? { ...CODING, snapshot: { ...CODING.snapshot, tasks, setup: TASK_SETUP } } : DATA[name]) }) });
  await sleep(60);
  const asked = confirmWith(page, false);
  buttonNamed(page, "Start planning").click();
  await sleep(20);
  assert.ok(asked[0].length <= 256, `${asked[0].length} characters`);
  assert.match(asked[0], /^Plan "improve coding logs view, .*…" in ai-dashboard with Codex\? This uses AI tokens\.$/);
});

test("a failed run can be retried with Claude or Codex and stays under Active", async () => {
  const tasks = [{ id: "0a1b2c3d", title: "upload images (ai-coding-agent, part 1/2)", repo: "ai-coding-agent", stage: "stopped",
    note: "the run ended without a pull request; see the bot chat", can_retry: true, blocks: true }];
  const page = await openPage("/tasks", { latencyMs: 10, respond: async (name) => ({ ok: true, status: 200,
    json: async () => (name === "coding" ? { ...CODING, snapshot: { ...CODING.snapshot, tasks, setup: TASK_SETUP } } : DATA[name]) }),
    onPost: async () => ({ ok: true, status: 202, json: async () => ({ id: "beef0051" }) }) });
  await sleep(60);
  assert.match(page.doc.querySelector(".task-switch").textContent, /Active 1/);
  assert.ok(buttonNamed(page, "Restart · Codex"));
  const asked = confirmWith(page, true);
  buttonNamed(page, "Restart · Claude").click();
  await sleep(60);
  assert.match(asked[0], /fresh with Claude\? Same approved plan/);
  assert.deepStrictEqual(page.bodies, [{ action: "retry_task", args: { task: "0a1b2c3d", tool: "claude" } }]);
});

test("Make a task with Autopilot ticked sends create_autopilot_task", async () => {
  const state = { tasks: [], sent: 0, actions: [] };
  const page = await openPage("/pm", tasksServer(state));
  await sleep(70);
  buttonNamed(page, "Normal task").click();
  buttonNamed(page, "Make task").click();
  await sleep(70);
  const box = page.doc.querySelector(".task-autopilot input");
  box.checked = true;
  box.dispatchEvent(new page.dom.window.Event("change", { bubbles: true }));
  confirmWith(page, true);
  buttonNamed(page, "Make task and plan").click();
  await sleep(60);
  assert.deepStrictEqual(page.bodies, [{ action: "create_autopilot_task", args: { repo: "ai-dashboard", text: "Normal task", todo: `app:${"b".repeat(32)}` } }]);
});

test("a task shows autopilot and switches it on or off", async () => {
  const tasks = [{ id: "0a1b2c3d", title: "add login", repo: "ai-dashboard", stage: "todo", autopilot: true }];
  const page = await openPage("/tasks", { latencyMs: 10, respond: async (name) => ({ ok: true, status: 200,
    json: async () => (name === "coding" ? { ...CODING, snapshot: { ...CODING.snapshot, tasks, setup: TASK_SETUP } } : DATA[name]) }),
    onPost: async () => ({ ok: true, status: 202, json: async () => ({ id: "beef0061" }) }) });
  await sleep(60);
  assert.match(page.doc.querySelector(".task-meta").textContent, /autopilot/);
  buttonNamed(page, "Autopilot off").click();
  await sleep(60);
  assert.deepStrictEqual(page.bodies, [{ action: "set_autopilot", args: { task: "0a1b2c3d", value: "off" } }]);
});

// ---------------------------------------------------------------- security

const SECURITY_REPORT = { ok: true, checked_at: Date.now() / 1000 - 120, stats: {
  ssh: { available: true, failed: 1240, failed_ips: 312, accepted: 2, password_logins: 1,
    top_attackers: [{ ip: "203.0.113.5", count: 410 }], top_users: [{ user: "root", count: 600 }],
    login_groups: [{ user: "roman", from: "192.0.2.10", method: "publickey", key: "ED25519 …ijklmnop", count: 18, last: Date.now() / 1000 - 60 },
      { user: "deploy", from: "192.0.2.11", method: "password", key: "", count: 2, last: null }] },
  fail2ban: { installed: true, jails: [{ name: "sshd", banned_now: 7, banned_total: 145, failed_total: 900 }] },
  sessions: [{ user: "roman", tty: "pts/0", since: "2026-10-16 10:01", from: "192.0.2.10" }],
  ports: [{ proto: "tcp", port: 22, process: "sshd" }, { proto: "udp", port: 51820, process: "wg" }],
  firewall: "active" },
  findings: [{ level: "high", title: "SSH accepts passwords", detail: "1240 failed SSH logins in 24 h", fix: "Set PasswordAuthentication no" }] };
const securityCardOf = (page) => [...page.doc.querySelectorAll("main section")].find((node) => node.querySelector("h2").textContent === "Security");
const securityOps = (security, extra = {}) => ({ latencyMs: 10, respond: async (name) => ({ ok: true, status: 200,
  json: async () => (name === "ops" ? { ...OPS, security } : DATA[name]) }), ...extra });

test("the Security card shows attacks, bans, sessions and what to fix", async () => {
  const page = await openPage("/ops", securityOps({ report: SECURITY_REPORT, running: false }));
  await sleep(60);
  const text = securityCardOf(page).textContent;
  assert.match(text, /1 configuration issue\(s\)/);
  assert.match(text, /checked [23]m ago|checked [23] min/);
  assert.match(text, /Failed SSH logins, 24 h1,240 from 312 IPs/);
  assert.match(text, /Successful logins, 24 h2 \(1 by password\)/);
  assert.match(text, /Banned now7/);
  assert.match(text, /Banned in total145/);
  assert.match(text, /Logged in nowroman from 192\.0\.2\.10/);
  assert.match(text, /Unreviewed exposure/);
  assert.match(text, /22\/tcp sshd/);
  assert.match(text, /51820\/udp wg/);
  assert.match(text, /Unfamiliar identity — review/);
  assert.match(text, /203\.0\.113\.5×410/);
  assert.match(text, /Who logged in/);
  assert.match(text, /roman from 192\.0\.2\.10×18 \(publickey, key ED25519 …ijklmnop\) · last \d/);
  assert.match(text, /deploy from 192\.0\.2\.11×2 \(password\)/);
  assert.match(text, /🔴 SSH accepts passwords/);
  assert.match(text, /Fix: Set PasswordAuthentication no/);
});

test("Check now posts with no options; a missing ai-audit shows its error", async () => {
  const page = await openPage("/ops", securityOps({ report: { ok: false, error: "ai-audit is not installed", checked_at: 1 }, running: false },
    { onPost: async () => ({ ok: true, status: 202, json: async () => ({ started: true }) }) }));
  await sleep(60);
  const card = securityCardOf(page);
  assert.match(card.textContent, /ai-audit is not installed/);
  buttonNamed(page, "Check now").click();
  await sleep(60);
  assert.deepStrictEqual(page.posts, ["/api/ops/security"]);
});

test("the Worker card sets review proposals at once and can review a repo now", async () => {
  const worker = { ...WORKER, review_proposals: 3, last_review: { repo: "ai-dashboard", at: Date.now() / 1000 - 3600, proposed: 2 } };
  const page = await openPage("/tasks", { latencyMs: 10, respond: async (name) => ({ ok: true, status: 200,
    json: async () => (name === "coding" ? { ...CODING, snapshot: { ...CODING.snapshot, tasks: [], setup: TASK_SETUP, worker } } : DATA[name]) }),
    onPost: async () => ({ ok: true, status: 202, json: async () => ({ id: `beef00${70 + page.bodies.length}` }) }) });
  await sleep(60);
  assert.match(workerCardOf(page).textContent, /Last review: ai-dashboard, 2 proposals, 1h/);
  selectValue(page, fieldSelect(page, "Code review proposals"), "5");
  await sleep(60);
  assert.deepStrictEqual(page.bodies, [{ action: "worker_reviews", args: { value: "5" } }]);
});

test("Review a repo now asks first and sends worker_review", async () => {
  const worker = { ...WORKER, review_proposals: 0 };
  const page = await openPage("/tasks", { latencyMs: 10, respond: async (name) => ({ ok: true, status: 200,
    json: async () => (name === "coding" ? { ...CODING, snapshot: { ...CODING.snapshot, tasks: [], setup: TASK_SETUP, worker } } : DATA[name]) }),
    onPost: async () => ({ ok: true, status: 202, json: async () => ({ id: "beef0081" }) }) });
  await sleep(60);
  assert.strictEqual(fieldSelect(page, "Code review proposals").selectedOptions[0].textContent, "Off");
  const asked = confirmWith(page, true);
  buttonNamed(page, "Review a repo now").click();
  await sleep(60);
  assert.match(asked[0], /uses AI tokens/);
  assert.deepStrictEqual(page.bodies, [{ action: "worker_review", args: {} }]);
});

test("Start planning names the planner chosen in Setup, and so does the Tasks subtitle", async () => {
  const tasks = [{ id: "0a1b2c3d", title: "token stats", repo: "ai-dashboard", stage: "todo" }];
  const setup = { ...TASK_SETUP, planner: "codex", implementer: "claude" };
  const page = await openPage("/tasks", { latencyMs: 10, respond: async (name) => ({ ok: true, status: 200,
    json: async () => (name === "coding" ? { ...CODING, snapshot: { ...CODING.snapshot, tasks, setup } } : DATA[name]) }) });
  await sleep(60);
  assert.match(page.doc.body.textContent, /1 task · planner codex/);
  const asked = confirmWith(page, false);
  buttonNamed(page, "Start planning").click();
  await sleep(20);
  assert.strictEqual(asked[0], 'Plan "token stats" in ai-dashboard with Codex? This uses AI tokens.');
});


test("security reviews separate port exposure from configuration and can be undone", async () => {
  const report = { ...SECURITY_REPORT, findings: [...SECURITY_REPORT.findings,
    { level: "low", title: "port 51820/udp is public (wg)", detail: "Review it", fix: "Close it" }] };
  const page = await openPage("/ops", securityOps({ report, running: false }));
  await sleep(60);
  let card = securityCardOf(page);
  assert.match(card.textContent, /1 configuration issue\(s\) · 2 service\(s\) to review · 2 login identity/);
  assert.doesNotMatch(card.textContent, /Fix: Close it/);
  const buttons = [...card.querySelectorAll("button")].filter((item) => item.textContent === "Mark expected");
  buttons[0].click();
  await sleep(100);
  card = securityCardOf(page);
  assert.match(card.textContent, /1 login identity\/identities to review/);
  assert.match(card.textContent, /Expected identity/);
  const portRow = [...card.querySelectorAll(".row")].find((item) => item.textContent.startsWith("22/tcp sshd"));
  portRow.querySelector("button").click();
  await sleep(100);
  card = securityCardOf(page);
  assert.match(card.textContent, /Expected listening services/);
  assert.match(card.textContent, /1 service\(s\) to review/);
  [...card.querySelectorAll("button")].find((item) => item.textContent === "Review again").click();
  await sleep(100);
  assert.match(securityCardOf(page).textContent, /2 login identity\/identities to review/);
});

test("oversized plans show scope advice and milestones before approval without sending actions", async () => {
  const plan = { ...PLAN, scope_assessment: { recommend_split: true,
    reason: "Likely exceeds a single implementation run <script>unsafe</script>",
    milestones: [null, "invalid", { title: "Persist checkpoint", acceptance: "Round-trip saved state" },
      { title: "Resume worker", acceptance: "Continue interrupted changes" }] } };
  const page = await openPage("/coding", codingWork({ pending_plan: plan }));
  await sleep(60);
  const advice = page.doc.querySelector(".plan-scope-advice");
  assert.match(advice.textContent, /Split recommended/);
  assert.match(advice.textContent, /Round-trip saved state/);
  assert.equal(advice.querySelector("script"), null);
  assert.ok(buttonNamed(page, "Approve"));
  assert.ok(buttonNamed(page, "Revise"));
  assert.equal(page.bodies.length, 0);
  assert.equal(buttonNamed(page, "Split into tasks"), undefined);
});

test("direct bugfix scope advice appears before confirm without a plan revision action", async () => {
  const page = await openPage("/coding", codingWork({ pending_branch: "fix/large-bug",
    pending_scope_assessment: { recommend_split: true, reason: "Several independently testable fixes",
      milestones: [{ title: "Fix checkpoint", acceptance: "Interrupted state persists" }] } }));
  await sleep(60);
  const advice = page.doc.querySelector(".plan-scope-advice");
  assert.match(advice.textContent, /Use Cancel, then plan one independently testable milestone/);
  assert.match(advice.textContent, /Interrupted state persists/);
  assert.ok(buttonNamed(page, "Confirm and run"));
  assert.ok(buttonNamed(page, "Cancel"));
  assert.equal(buttonNamed(page, "Revise"), undefined);
  assert.equal(page.bodies.length, 0);
});


test("same-repository milestone split offers a confirmed split action", async () => {
  const plan = { ...PLAN, repositories: [{ name: "repo", changes: "context controls" }],
    can_split_milestones: true, scope_assessment: { recommend_split: true,
      milestones: [{ title: "Persist", acceptance: "Round trip" }, { title: "Inspect", acceptance: "Owner only" }] } };
  const page = await openPage("/coding", codingWork({ pending_plan: plan }));
  await sleep(60);
  assert.match(page.doc.querySelector(".plan-scope-advice").textContent, /Use Split into tasks/);
  assert.ok(buttonNamed(page, "Split into tasks"));
  assert.equal(page.bodies.length, 0);
  const asked = confirmWith(page, true);
  buttonNamed(page, "Split into tasks").click();
  await sleep(100);
  assert.match(asked[0], /one task per suggested milestone/);
  assert.deepStrictEqual(page.bodies, [{ action: "split_plan", args: {} }]);
});

test("milestone splitting waits for confirmation and is hidden after approval", async () => {
  const plan = { ...PLAN, can_split_milestones: true,
    scope_assessment: { recommend_split: true, milestones: [
      { title: "Persist", acceptance: "Round trip" }, { title: "Inspect", acceptance: "Owner only" }] } };
  const page = await openPage("/coding", codingWork({ pending_plan: plan }));
  await sleep(60);
  confirmWith(page, false);
  buttonNamed(page, "Split into tasks").click();
  await sleep(60);
  assert.equal(page.bodies.length, 0);
  const approved = await openPage("/coding", codingWork({ pending_plan: { ...plan, approved: true } }));
  await sleep(60);
  assert.equal(buttonNamed(approved, "Split into tasks"), undefined);
});


test("switching the active project does not rebind a pending plan", async () => {
  const plan = { ...PLAN, repository: "ai-dashboard",
    repositories: [{ name: "ai-pm-agent", changes: "Verify baseline" }] };
  const page = await openPage("/coding", codingWork({ pending_plan: plan,
    project: { name: "ai-pm-agent", repository: "o/pm", branch: "main" } }));
  await sleep(60);
  assert.deepStrictEqual(workButtons(page), ["Move to ai-pm-agent", "Revise", "Cancel"]);
  assert.equal(buttonNamed(page, "Approve"), undefined);
});
