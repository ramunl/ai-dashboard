// Split groups are display/navigation containers. Every action still targets a child task.
function taskGroupId(task) {
  return typeof task.group === "string" && task.group.trim() && task.group.length <= 200
    ? task.group : null;
}

function taskPartNumber(value) {
  return Number.isSafeInteger(value) && value > 0 && value <= 1000 ? value : null;
}

function taskGroupTitle(tasks) {
  const named = tasks.find(task => typeof task.group_title === "string" && task.group_title.trim());
  if (named) return named.group_title.trim().slice(0, 300);
  const titles = tasks.map(task => String(task.title || "").replace(/ \([^()]+, part \d+\/\d+\)$/, ""));
  return titles[0] && titles.every(title => title === titles[0])
    && (tasks.length > 1 || titles[0] !== tasks[0].title) ? titles[0] : "Split task";
}

function taskListItems(tasks) {
  const groups = new Map();
  const items = [];
  tasks.forEach((task, index) => {
    const id = taskGroupId(task);
    if (!id) { items.push({ task, index }); return; }
    if (!groups.has(id)) groups.set(id, { groupId: id, subtasks: [], index });
    const group = groups.get(id);
    group.subtasks.push(task);
    group.index = index; // Position a group at its newest child's position.
  });
  // Older splits replaced the milestone but retained its dependency chain.
  // Match a missing slot only when a sibling links to the nested chain's endpoint.
  const paths = new Map();
  for (const group of groups.values()) {
    group.title = taskGroupTitle(group.subtasks);
    const path = group.subtasks.find(task => task.group_path?.length)?.group_path;
    if (path) paths.set(group.groupId, path);
  }
  for (const child of groups.values()) {
    if (paths.has(child.groupId)) continue;
    const matches = [];
    for (const parent of groups.values()) {
      if (parent === child || parent.title !== child.title) continue;
      const total = taskPartNumber(parent.subtasks[0].parts);
      if (!total || parent.subtasks.length !== total - 1) continue;
      const missing = Array.from({ length: total }, (_, i) => i + 1)
        .filter(part => !parent.subtasks.some(task => task.part === part));
      if (missing.length !== 1) continue;
      const part = missing[0];
      const first = child.subtasks.find(task => task.part === 1);
      const last = child.subtasks.find(task => task.part === task.parts);
      const previous = parent.subtasks.find(task => task.part === part - 1);
      const next = parent.subtasks.find(task => task.part === part + 1);
      if ((!previous && !next) || (previous && first?.after !== previous.id)
          || (next && (!last || next.after !== last.id))) continue;
      matches.push({ group: parent.groupId, title: parent.title, part, parts: total });
    }
    if (matches.length === 1) paths.set(child.groupId, matches);
  }
  for (const [id, path] of paths) {
    let child = groups.get(id);
    for (const link of [...path].reverse()) {
      if (!link.group || !taskPartNumber(link.part) || !taskPartNumber(link.parts)) break;
      if (!groups.has(link.group)) groups.set(link.group, {
        groupId: link.group, title: link.title, subtasks: [], index: child.index
      });
      const parent = groups.get(link.group);
      if (child.parent || parent === child) break;
      let ancestor = parent;
      while (ancestor && ancestor !== child) ancestor = ancestor.parent;
      if (ancestor) break;
      Object.assign(child, { parent, part: link.part, parts: link.parts });
      parent.subtasks.push(child);
      child = parent;
    }
  }
  for (const group of groups.values()) {
    group.subtasks.sort((a, b) => (taskPartNumber(a.part) || 1001) - (taskPartNumber(b.part) || 1001));
    group.total = Math.max(group.subtasks.length, ...group.subtasks.map(t => taskPartNumber(t.parts) || 0),
      ...group.subtasks.map(t => taskPartNumber(t.part) || 0));
    if (group.parent) continue;
    if (group.total === 1) items.push({ task: group.subtasks[0], index: group.index });
    else items.push(group);
  }
  return items.sort((left, right) => left.index - right.index);
}

function taskItemFinished(item) {
  return item.subtasks ? item.subtasks.length === item.total
    && new Set(item.subtasks.map(task => taskPartNumber(task.part))).size === item.total
    && item.subtasks.every(task => taskPartNumber(task.part) && (task.subtasks ? taskItemFinished(task) : isTaskFinished(task)))
    : isTaskFinished(item.task);
}

function partCompleted(task) {
  return task.subtasks ? task.subtasks.length === task.total && task.subtasks.every(partCompleted)
    : ["done", "deployed"].includes(taskStage(task));
}

function taskGroupSummary(group) {
  const completed = group.subtasks.filter(partCompleted).length;
  const notes = [`${completed} of ${group.total} completed`];
  const counts = new Map();
  for (const task of group.subtasks) {
    if (partCompleted(task)) continue;
    const label = task.subtasks ? "split" : task.stage === "todo" && task.waiting_for ? "waiting"
      : (TASK_STATUS[taskStage(task)] || { label: task.stage || "Unknown" }).label.toLowerCase();
    counts.set(label, (counts.get(label) || 0) + 1);
  }
  for (const [label, count] of counts) notes.push(`${count} ${label}`);
  if (group.subtasks.length < group.total) notes.push(`${group.total - group.subtasks.length} not in this list`);
  return notes.join(" · ");
}

function taskGroupRow(group) {
  const node = el("article", null, "task task-group");
  const button = el("button", null, "task-group-link");
  button.type = "button";
  button.setAttribute("aria-label", `Open subtasks: ${group.title}`);
  button.addEventListener("click", () => navigate(`tasks/group?group=${encodeURIComponent(group.groupId)}`));
  const caption = el("span", null, "task-group-caption");
  const badge = el("span", `Split into ${group.total} parts`, "task-status");
  badge.dataset.tone = "review";
  const arrow = el("span", "›", "task-group-arrow");
  arrow.setAttribute("aria-hidden", "true");
  caption.append(badge, arrow);
  button.append(el("span", group.parent ? `${group.part}. ${group.title === group.parent.title ? "Nested milestones" : group.title}` : group.title, "task-group-title"), caption,
    el("span", taskGroupSummary(group), "task-meta task-group-summary"));
  node.append(button);
  return node;
}

function taskGroupPage(view) {
  const { tasks, runProgress, page } = taskPageState(view);
  const back = el("button", "← All tasks", "row-button work-secondary task-group-back");
  back.type = "button";
  back.addEventListener("click", goBack);
  const id = new URLSearchParams(location.search).get("group");
  function findGroup(items) {
    for (const item of items) {
      if (!item.subtasks) continue;
      if (item.groupId === id) return item;
      const nested = findGroup(item.subtasks);
      if (nested) return nested;
    }
  }
  const group = tasks && findGroup(taskListItems(tasks));
  if (group?.parent) {
    back.textContent = "← Parent task";
    back.dataset.parentPath = "tasks/group?group=" + encodeURIComponent(group.parent.groupId);
  }
  if (!group) return { ...page, title: "Task group", subtitle: "", nodes: [card("Subtasks", back,
    muted(tasks ? "This group is no longer in the task list." : "Task groups are unavailable until task data loads."))] };
  const rows = group.subtasks.map((task, index) => {
    if (task.subtasks) return taskGroupRow(task);
    const node = taskRow(task, runProgress);
    const number = taskPartNumber(task.part) || index + 1;
    const title = node.querySelector(".task-title");
    title.textContent = `${number}. ${task.title}`;
    return node;
  });
  const notes = [el("p", taskGroupSummary(group), "card-note")];
  if (group.subtasks.length < group.total) notes.push(el("p",
    "Some parts have been removed or archived. Only tasks still in the list are shown; their completion is unknown.", "card-note"));
  return { ...page, title: group.title, subtitle: `Split into ${group.total} parts`,
    nodes: [card("Subtasks", back, ...notes, ...rows)] };
}
