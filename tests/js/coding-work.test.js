// Coding › Work card and the Now card's Stop run control: the free-text start
// form, the implementation queue, and stopping the active run.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { JSDOM } = require("jsdom");

const root = path.join(__dirname, "../../ai_dashboard/static");
const source = fs.readFileSync(path.join(root, "index.html"), "utf8")
  .replace('<script src="/static/vendor/telegram-web-app.js"></script>', "")
  .replace(/<script src="\/static\/(.+?)"><\/script>/g, (_, file) =>
    `<script>${fs.readFileSync(path.join(root, file), "utf8")}</script>`);
const tick = () => new Promise(resolve => setTimeout(resolve, 20));

const codingSnapshot = (over = {}) => ({
  project: { name: "repo", repository: "ramunl/repo", branch: "main" },
  setup: { projects: [{ name: "repo", active: true }], models: [],
    planner: "codex", implementer: "claude", actions: [] },
  running: { status: "RUNNING", branch: "feature/x", phase: "implementing" },
  queue: [],
  planning_agent: "codex",
  implementation_agent: "claude",
  verbosity: "normal",
  limits: null,
  version: "1",
  core: "2",
  ...over,
});

async function page(t, { path: route, snapshot }) {
  const state = { posts: [], confirmations: [],
    snapshot: structuredClone(snapshot), post: async () => ({ id: "request1" }) };
  const dom = new JSDOM(source, {
    url: `https://dashboard.test/${route}`, runScripts: "dangerously", pretendToBeVisual: true,
    beforeParse(w) {
      w.Telegram = { WebApp: { initData: "signed", ready() {}, expand() {},
        showConfirm(message, callback) { state.confirmations.push({ message, callback }); },
        BackButton: { show() {}, hide() {}, onClick() {} } } };
      w.fetch = async (url, init) => {
        if (init && init.method === "POST") {
          assert.equal(url, "/api/coding/actions");
          state.posts.push(JSON.parse(init.body));
          const answer = await state.post(init);
          return { ok: true, json: async () => answer };
        }
        if (state.get) return state.get(url, init);
        return { ok: true, json: async () => ({ snapshot: state.snapshot,
          task_progress: { deployed: {}, closed: [] } }) };
      };
    },
  });
  t.after(() => dom.window.close());
  state.w = dom.window;
  state.refresh = async () => { await dom.window.refresh(); await tick(); };
  await tick();
  return state;
}

function cardByTitle(p, title) {
  return [...p.w.document.querySelectorAll("section")]
    .find(section => section.querySelector("h2")
      && section.querySelector("h2").textContent === title);
}

function buttonNamed(p, title, label) {
  return [...cardByTitle(p, title).querySelectorAll("button")]
    .find(button => button.textContent === label);
}

test("new work posts start_work only after a confirmed, normalized draft", async t => {
  const p = await page(t, { path: "coding", snapshot: codingSnapshot({ running: null }) });
  const draft = cardByTitle(p, "Work").querySelector("textarea");
  const plan = () => buttonNamed(p, "Work", "Plan");

  plan().click();
  assert.deepEqual(p.confirmations, []);
  assert.deepEqual(p.posts, []);

  draft.value = "  add a login\n page  ";
  draft.dispatchEvent(new p.w.Event("input", { bubbles: true }));
  plan().click();
  assert.equal(p.confirmations.length, 1);
  assert.match(p.confirmations[0].message, /Plan "add a login page"\? This uses AI tokens/);
  assert.deepEqual(p.posts, []);
  p.confirmations.shift().callback(false);
  await p.refresh();
  assert.deepEqual(p.posts, []);

  plan().click();
  p.confirmations.shift().callback(true);
  assert.deepEqual(p.posts, [{ action: "start_work", args: { kind: "plan", text: "add a login page" } }]);
  await tick();
});

test("a queued task removes only after confirmation with its id", async t => {
  const p = await page(t, { path: "coding", snapshot: codingSnapshot({
    queue: [{ id: 7, branch: "feature/queued", label: "implementation" }],
  }) });
  assert.match(cardByTitle(p, "Work").textContent, /Implementation queue · 1/);
  const remove = buttonNamed(p, "Work", "Remove");
  remove.click();
  assert.match(p.confirmations[0].message, /#7 \(feature\/queued\)/);
  assert.deepEqual(p.posts, []);
  p.confirmations.shift().callback(false);
  assert.equal(remove.disabled, false);
  assert.deepEqual(p.posts, []);

  remove.click();
  p.confirmations.shift().callback(true);
  assert.deepEqual(p.posts, [{ action: "remove_queued", args: { task: "7" } }]);
  await tick();
});

test("a stalled paused or legacy queue runs after confirmation", async t => {
  const queue = [{ id: 7, branch: "feature/queued", label: "implementation" }];
  for (const [paused, label] of [[true, "Resume queue"], [undefined, "Run the queue"]]) {
    const p = await page(t, { path: "coding", snapshot: codingSnapshot({
      running: null, queue, queue_paused: paused,
    }) });
    const resume = buttonNamed(p, "Work", label);
    resume.click();
    assert.match(p.confirmations[0].message, /1 queued task.*AI tokens/);
    assert.deepEqual(p.posts, []);
    p.confirmations.shift().callback(false);
    assert.deepEqual(p.posts, []);
    resume.click();
    p.confirmations.shift().callback(true);
    assert.deepEqual(p.posts, [{ action: "confirm_work", args: {} }]);
    await tick();
  }
});

test("the Now card stops the run only after confirmation with its token", async t => {
  const stopToken = "0123456789abcdef".repeat(2);
  const running = { status: "RUNNING", branch: "feature/x", phase: "implementing",
    can_stop: true, stop_token: stopToken };
  const p = await page(t, { path: "coding", snapshot: codingSnapshot({ running }) });
  const stop = () => buttonNamed(p, "Now", "Stop run");

  assert.ok(stop(), "a stoppable run shows a Stop run button in the Now card");
  stop().click();
  assert.match(p.confirmations[0].message, /feature\/x.*Saved work.*queue will pause/);
  assert.deepEqual(p.posts, []);
  p.confirmations.shift().callback(false);
  await p.refresh();
  assert.equal(stop().disabled, false);
  assert.deepEqual(p.posts, []);

  stop().click();
  p.confirmations.shift().callback(true);
  assert.deepEqual(p.posts, [{ action: "stop_run", args: { token: stopToken } }]);
  await tick();

  p.snapshot.running = { ...running, can_stop: false, stop_token: undefined, stopping: true };
  await p.refresh();
  assert.equal(buttonNamed(p, "Now", "Stop run"), undefined);
  const stopping = buttonNamed(p, "Now", "Stopping…");
  assert.equal(stopping.disabled, true);
});

test("the Now card uses the current busy state and requires a valid stop token", async t => {
  const running = { ...codingSnapshot().running, can_stop: true,
    stop_token: "0123456789abcdef".repeat(2) };
  const p = await page(t, { path: "coding", snapshot: codingSnapshot({
    running, thinking: { kind: "plan", started_at: Date.now() / 1000 },
  }) });
  const stop = () => buttonNamed(p, "Now", "Stop run");
  assert.equal(stop().disabled, true);

  p.snapshot.thinking = null;
  await p.refresh();
  assert.equal(stop().disabled, false);

  for (const token of ["a".repeat(31), "A".repeat(32), running.stop_token + "a", undefined]) {
    p.snapshot.running = { ...running, stop_token: token };
    await p.refresh();
    assert.equal(stop(), undefined);
  }
});

test("long plan request stays collapsed with the revision reason visible", async t => {
  const feature = "Original request with milestone context. ".repeat(20);
  const blocker = "Name the repository in a verification step.";
  const p = await page(t, { path: "coding", snapshot: codingSnapshot({ running: null,
    pending_plan: { id: "p", revision: 1, feature, repository: "repo", approval_blocker: blocker } }) });
  const request = [...p.w.document.querySelectorAll("details")]
    .find(node => node.querySelector("summary")?.textContent === "Full task request");
  assert.equal(request.open, false);
  assert.equal(request.querySelector("p").textContent, feature);
  assert.ok(request.previousElementSibling.textContent.includes(blocker));
});
