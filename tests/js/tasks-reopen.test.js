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
const task = { id: "0a1b2c3d", title: "Fix <script>text</script>", repo: "repo", stage: "done", can_reopen: true };
async function page(t, tasks = [task]) {
  const state = { posts: [], confirmations: [], tasks, actions: [], deployed: {}, post: async () => ({ id: "request1" }) };
  const dom = new JSDOM(source, {
    url: "https://dashboard.test/tasks", runScripts: "dangerously", pretendToBeVisual: true,
    beforeParse(w) {
      w.Telegram = { WebApp: { initData: "signed", ready() {}, expand() {},
        showConfirm(message, callback) { state.confirmations.push({ message, callback }); },
        BackButton: { show() {}, hide() {}, onClick() {} } } };
      w.fetch = async (url, init) => {
        if (init.method === "POST") {
          state.posts.push(JSON.parse(init.body));
          const answer = await state.post(init);
          return { ok: true, json: async () => answer };
        }
        if (state.get) return state.get(url, init);
        return { ok: true, json: async () => ({ snapshot: { tasks: state.tasks,
          setup: { planner: "codex", actions: state.actions } },
          task_progress: { deployed: state.deployed, closed: [task.id] } }) };
      };
    },
  });
  t.after(() => dom.window.close());
  state.w = dom.window;
  state.buttons = () => [...dom.window.document.querySelectorAll("button")];
  state.button = label => state.buttons().find(b => b.textContent === label);
  state.refresh = async () => { await dom.window.refresh(); await tick(); };
  await tick();
  dom.window.eval('taskFilter = "finished"');
  await state.refresh();
  return state;
}

test("eligibility is explicit, including derived Deployed; Retry keeps its meaning", async t => {
  const p = await page(t);
  for (const [stage, eligible, visible] of [
    ["done", true, true], ["stopped", true, true], ["done", undefined, false],
    ["done", false, false], ["done", "true", false], ["pr", true, false], ["todo", true, false],
  ]) {
    p.tasks = [{ ...task, stage, can_reopen: eligible }];
    p.w.eval('taskFilter = "all"');
    await p.refresh();
    assert.equal(Boolean(p.button("Reopen")), visible);
  }
  p.tasks = [task]; p.deployed = { [task.id]: 1000 };
  await p.refresh();
  assert.equal(p.w.document.querySelector(".task-status").textContent, "Deployed");
  assert.ok(p.button("Reopen"));
  p.tasks = [{ ...task, stage: "stopped", can_retry: true }];
  await p.refresh();
  assert.equal(p.button("Start planning"), undefined);
  p.button("Restart · Codex").click();
  assert.match(p.confirmations[0].message, /Same approved plan/);
});

test("confirmation, cancellation, duplicate protection and completion reveal Active", async t => {
  const p = await page(t);
  const first = p.button("Reopen"); first.click(); first.click();
  assert.equal(p.confirmations.length, 1);
  assert.match(p.confirmations[0].message, /Fresh planning uses AI tokens and requires approval/);
  assert.match(p.confirmations[0].message, /history is preserved/);
  p.confirmations[0].callback(false);
  assert.equal(first.disabled, false);
  assert.equal(p.posts.length, 0);
  first.click(); p.confirmations[1].callback(true);
  await tick(); await p.refresh();
  assert.deepEqual(p.posts, [{ action: "reopen_task", args: { task: task.id } }]);
  assert.ok(p.button("Sending…").disabled);
  p.button("Sending…").click();
  assert.equal(p.posts.length, 1);
  assert.equal(p.w.eval("taskFilter"), "finished");
  assert.doesNotMatch(p.w.document.getElementById("alert").textContent, /Reopened/);
  p.tasks = [{ ...task, stage: "todo", can_reopen: false, attempt: 2,
    attempt_history: [{ stage: "done", merged_at: 1000, merge_commit: "abc" }] }];
  p.deployed = {};
  p.actions = [{ id: "request1", status: "done", message: "Reopened as To do. A fresh plan requires approval." }];
  await p.refresh();
  assert.equal(p.w.eval("taskFilter"), "active");
  assert.match(p.w.document.getElementById("alert").textContent, /Reopened as To do/);
  assert.equal(p.w.document.querySelector(".task-status").textContent, "To do");
  assert.match(p.w.document.querySelector(".task-meta").textContent, /todo closed/);
  assert.doesNotMatch(p.w.document.querySelector(".task-meta").textContent, /deployed|merged/);
  assert.ok(p.button("Start planning"));
});

for (const status of ["rejected", "expired", "failed"]) {
  test(`${status} uses agent feedback without switching filters`, async t => {
    const p = await page(t); p.button("Reopen").click(); p.confirmations[0].callback(true);
    await tick();
    p.actions = [{ id: "request1", status, message: `Agent ${status}` }];
    await p.refresh();
    assert.equal(p.w.document.getElementById("alert").textContent, `Agent ${status}`);
    assert.equal(p.w.eval("taskFilter"), "finished");
    assert.equal(p.button("Reopen").disabled, false);
  });
}

test("submission failure, slow submission and unanswered action recover", async t => {
  const p = await page(t);
  p.post = async () => { throw new Error("offline"); };
  p.button("Reopen").click(); p.confirmations[0].callback(true); await tick(); await p.refresh();
  assert.match(p.w.document.getElementById("alert").textContent, /Not sent: offline/);
  let resolve;
  p.post = () => new Promise(r => { resolve = r; });
  p.button("Reopen").click(); p.confirmations[1].callback(true); await tick(); await p.refresh();
  assert.ok(p.button("Sending…").disabled);
  resolve({ id: "slow" }); await tick();
  p.w.eval('pendingActions.get("slow").startedAt = Date.now() - ACTION_TIMEOUT_MS - 1');
  await p.refresh();
  assert.equal(p.w.document.getElementById("alert").textContent, "No answer from the coding agent.");
  p.actions = [{ id: "slow", status: "done", message: "Late success" }];
  await p.refresh();
  assert.equal(p.w.eval("taskFilter"), "finished");
  assert.doesNotMatch(p.w.document.getElementById("alert").textContent, /Late success/);
});

test("navigation cancels confirmation and ignores stale snapshot responses", async t => {
  const p = await page(t);
  p.button("Reopen").click();
  p.w.navigate("coding/projects"); await tick();
  p.confirmations[0].callback(true);
  assert.equal(p.posts.length, 0);
  p.w.navigate("tasks"); await tick();
  p.button("Reopen").click(); p.confirmations[1].callback(true); await tick();
  let resolve;
  p.get = () => new Promise(r => { resolve = r; });
  const pending = p.w.refresh(); await tick();
  const stale = resolve;
  p.get = null;
  p.w.navigate("coding/projects"); await tick();
  stale({ ok: true, json: async () => ({ snapshot: { tasks: [], setup: {
    actions: [{ id: "request1", status: "done", message: "Stale success" }] } } }) });
  await pending;
  assert.equal(p.w.location.pathname, "/coding/projects");
  assert.equal(p.w.eval("taskFilter"), "finished");
  assert.doesNotMatch(p.w.document.getElementById("alert").textContent, /Stale success/);
});

test("unanswered submission times out without reporting success", async t => {
  const p = await page(t);
  p.w.eval(`{
    const send = postAction;
    postAction = (path, initData, payload) => send(path, initData, payload, 20);
  }`);
  p.post = init => new Promise((resolve, reject) => {
    init.signal.addEventListener("abort", () => reject(new Error("aborted")));
  });
  p.button("Reopen").click(); p.confirmations[0].callback(true);
  await tick(); await tick(); await p.refresh();
  assert.match(p.w.document.getElementById("alert").textContent, /Not sent: no answer.*refresh before retrying/);
  assert.equal(p.w.eval("taskFilter"), "finished");
  assert.equal(p.button("Reopen").disabled, false);
});

test("resume requires explicit checkpoint eligibility; fresh and resume remain distinct", async t => {
  const p = await page(t, [{ ...task, stage: "stopped", can_reopen: false, can_retry: true,
    can_resume: true, resume_summary: "Saved changes in three files" }]);
  p.w.eval('taskFilter = "all"'); await p.refresh();
  assert.match(p.w.document.body.textContent, /Saved changes in three files/);
  assert.equal(p.posts.length, 0);
  const resume = p.button("Resume with Codex"); resume.click(); resume.click();
  assert.equal(p.confirmations.length, 1);
  assert.match(p.confirmations[0].message, /Continue from saved branch and edits/);
  p.confirmations[0].callback(false); assert.equal(resume.disabled, false);
  resume.click(); p.confirmations[1].callback(true); await tick();
  assert.deepEqual(p.posts, [{ action: "resume_task", args: { task: task.id, tool: "codex" } }]);
});

test("missing or rejected checkpoints explain why resume is unavailable", async t => {
  const p = await page(t);
  p.w.eval('taskFilter = "all"');
  for (const eligible of [undefined, false, "true"]) {
    p.tasks = [{ ...task, stage: "stopped", can_retry: true, can_resume: eligible,
      resume_reason: "Checkpoint base changed" }];
    await p.refresh();
    assert.equal(p.button("Resume with Codex"), undefined);
    assert.equal(p.button("Resume unavailable"), undefined);
    assert.match(p.w.document.body.textContent, /Resume unavailable: Checkpoint base changed/);
  }
  p.button("Restart · Codex").click();
  assert.match(p.confirmations[0].message, /Saved work is preserved, but implementation restarts/);
  p.confirmations[0].callback(true); await tick();
  assert.deepEqual(p.posts, [{ action: "retry_task", args: { task: task.id, tool: "codex" } }]);
});


test("waiting tasks can request fresh checks, with confirmation and duplicate protection", async t => {
  const waiting = { ...task, stage: "todo", can_reopen: false,
    waiting_for: "dependency evidence unknown; fresh verification required" };
  const p = await page(t, [waiting]);
  p.w.eval('taskFilter = "all"');
  await p.refresh();
  assert.equal(p.button("Start planning"), undefined);
  const check = p.button("Check & start");
  assert.ok(check);
  check.click(); check.click();
  assert.equal(p.confirmations.length, 1);
  assert.match(p.confirmations[0].message, /If they pass, start planning/);
  assert.match(p.confirmations[0].message, /uses AI tokens/);
  assert.match(p.confirmations[0].message, /task stays waiting/);
  assert.equal(p.posts.length, 0);
  p.confirmations[0].callback(false);
  assert.equal(check.disabled, false);
  check.click(); p.confirmations[1].callback(true);
  await tick();
  assert.deepEqual(p.posts, [{ action: "start_task", args: { task: task.id } }]);
  check.click();
  assert.equal(p.posts.length, 1);
  p.actions = [{ id: "request1", status: "failed", message: "This part waits: predecessor is unmerged." }];
  await p.refresh();
  assert.match(p.w.document.getElementById("alert").textContent, /predecessor is unmerged/);
  assert.equal(p.w.document.querySelector(".task-status").textContent, "Waiting");
  assert.equal(p.button("Check & start").disabled, false);
});

test("stop implementation confirms exact attempt, cancellation sends nothing, stopping is disabled", async t => {
  const running = { ...task, stage: "implementing", can_reopen: false, can_stop: true, stopping: false, stop_token: "a".repeat(32) };
  const p = await page(t, [running]);
  p.w.eval('taskFilter = "all"'); await p.refresh();
  const button = p.button("Stop implementation");
  assert.ok(button);
  button.click();
  assert.match(p.confirmations[0].message, /saved work will be preserved/);
  p.confirmations[0].callback(false);
  assert.equal(p.posts.length, 0);
  button.click(); p.confirmations[1].callback(true); await tick();
  assert.deepEqual(p.posts, [{ action: "stop_task", args: { task: task.id, token: "a".repeat(32) } }]);
  p.tasks = [{ ...running, stopping: true }]; await p.refresh();
  assert.ok(p.button("Stopping…").disabled);
  p.tasks = [{ ...running, can_stop: false }]; await p.refresh();
  assert.equal(p.button("Stop implementation"), undefined);
});


test("merged-PR review is explicit and never starts another implementation", async t => {
  const p = await page(t, [{...task, stage:"todo", can_reopen:false, can_reconcile:true}]);
  p.w.eval('taskFilter = "all"'); await p.refresh();
  const button=p.button("Check merged PR");
  assert.ok(button);
  button.click(); button.click();
  assert.equal(p.confirmations.length,1);
  assert.equal(p.posts.length,0);
  assert.match(p.confirmations[0].message,/No implementation will start/);
  p.confirmations[0].callback(false);
  assert.equal(button.disabled,false);
  button.click(); p.confirmations[1].callback(true); await tick();
  assert.deepEqual(p.posts,[{action:"reconcile_task",args:{task:task.id}}]);
});

test("legacy snapshots do not offer completion reconciliation", async t => {
  const p=await page(t,[{...task,stage:"stopped"}]);
  assert.equal(p.button("Check merged PR"),undefined);
});

test("task cards show creation time and saved AI history separately", async t => {
  const created = 1794513508;
  const p = await page(t, [{ ...task, created_at: created, ai: {
    split: { tool: "codex", model: "gpt-6.1-sol" },
    planner: { tool: "claude-code", model: "deepseek-v4-pro" },
    implementer: { tool: "codex", model: "gpt-6.1-terra" },
  } }]);
  const text = p.w.document.body.textContent;
  assert.ok(text.includes(`Created ${new p.w.Date(created * 1000).toLocaleString()}`));
  assert.ok(text.includes("Split planned with: Codex · gpt-6.1-sol"));
  assert.ok(text.includes("Planned with: Claude Code · deepseek-v4-pro"));
  assert.ok(text.includes("Implementer: Codex · gpt-6.1-terra"));
});

test("missing historical models remain unknown and model text is escaped", async t => {
  const p = await page(t, [{ ...task, created_at: null, ai: {
    implementer: { tool: "claude", model: "<img src=x onerror=alert(1)>" },
  } }]);
  assert.equal(p.w.document.querySelector(".task-ai img"), null);
  assert.ok(p.w.document.body.textContent.includes("<img src=x onerror=alert(1)>"));
  assert.ok(!p.w.document.body.textContent.includes("Created Invalid Date"));
  p.tasks = [{ ...task }];
  await p.refresh();
  assert.ok(p.w.document.body.textContent.includes("AI model history not recorded."));
});

test("stopped task shows its cause alongside the PR outcome", async t => {
  const p = await page(t, [{ ...task, stage: "stopped", stop_reason: "Insufficient balance.",
    note: "the run ended without a pull request; GitHub confirmed none" }]);
  assert.match(p.w.document.querySelector(".task").textContent, /Stop reason: Insufficient balance\./);
  assert.match(p.w.document.querySelector(".task").textContent, /GitHub confirmed none/);
});
