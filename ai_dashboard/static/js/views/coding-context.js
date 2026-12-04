// Coding › Context card (CTX09): the prerequisite evidence the coding agent
// keeps for each initiative. Only non-secret facts are rendered — the
// initiative id, health/freshness labels, age, evidence state, omission/
// truncation counts, packet_id + sha256 refs and dependency blocker codes.
// Never summaries, paths or transcripts.
//
// The coding agent publishes the v1 context under "context_status" on each
// initiative:
//
//   {
//     "id": "5a9c68fe",
//     "context_status": {
//       "health": "healthy" | "degraded" | "blocked" | "unavailable" | "unknown",
//       "freshness": "fresh" | "stale" | ...,        // or null
//       "evidence_state": "none" | "partial" | "complete",  // or null
//       "observed_at": 1720000000,                    // epoch seconds, or null
//       "omission_count": 0,
//       "truncation_count": 1,
//       "packet_refs": [{"packet_id": "...", "sha256": "..."}],
//       "dependency_blockers": ["dependency:repo:x/y", ...],
//     },
//     "decision": {...}   // legacy only; v1 initiatives drop it
//   }
//
// A pre-v1 snapshot keeps the old top-level health/freshness/omissions/
// truncations/packets/blockers fields; those are not read here, so an old
// initiative degrades to Unknown health and empty evidence rather than
// breaking or synthesising values.

const CONTEXT_HEALTH = {
  healthy: { label: "Healthy", tone: "done" },
  degraded: { label: "Degraded", tone: "attention" },
  blocked: { label: "Blocked", tone: "attention" },
  unavailable: { label: "Unavailable", tone: "todo" },
  unknown: { label: "Unknown", tone: "todo" },
};

// The inline revision editor: which initiative's decision is being approved
// or rejected, and the revision the owner has typed.
let contextEditor = null;
let contextRevisionDraft = "";

// Age is derived from the v1 observed_at timestamp; a missing or malformed
// timestamp stays "age unknown" instead of being guessed.
function contextAge(observedAt) {
  if (typeof observedAt !== "number" || !Number.isFinite(observedAt)) return "age unknown";
  return `age ${formatDuration(Math.max(0, Date.now() / 1000 - observedAt))}`;
}

// A packet reference: only its id and checksum, never its contents.
function contextPacket(packet) {
  if (!packet || typeof packet !== "object" || Array.isArray(packet)) return null;
  const parts = [];
  if (typeof packet.packet_id === "string" && packet.packet_id) {
    parts.push(`packet ${packet.packet_id}`);
  }
  if (typeof packet.sha256 === "string" && packet.sha256) {
    parts.push(`sha256 ${packet.sha256}`);
  }
  return parts.length ? el("div", parts.join(" · "), "card-note context-packet") : null;
}

function contextBlockers(blockers) {
  if (!Array.isArray(blockers) || !blockers.length) return [];
  return [el("div", `Blocked by: ${blockers.join(" · ")}`, "card-note context-blockers")];
}

// Confirm, then queue the request. Navigation or a new pending action is
// re-checked before the send, like every other dashboard action.
function contextButton(label, key, action, args, question) {
  const button = el("button", label, "row-button");
  button.type = "button";
  button.disabled = hasPendingActions();
  if (isActionPending(key)) button.textContent = "Sending…";
  button.addEventListener("click", () => {
    if (button.disabled) return;
    button.disabled = true;
    const origin = generation;
    askConfirmation(question, (isConfirmed) => {
      if (origin !== generation) return;
      if (isConfirmed) requestAction(key, action, args);
      else button.disabled = hasPendingActions();
    });
  });
  return button;
}

// Approve / reject needs a revision: open an inline input seeded with the
// agent's latest published revision, then send after confirmation.
function decisionButton(label, action, scope, id, code, revision) {
  const key = `context:${action}:${id}`;
  const button = el("button", label, "row-button");
  button.type = "button";
  button.disabled = hasPendingActions();
  if (isActionPending(key)) button.textContent = "Sending…";
  button.addEventListener("click", () => {
    if (button.disabled) return;
    const isOpen = contextEditor && contextEditor.key === key;
    contextEditor = isOpen ? null : { key, scope, id, code, action, revision };
    contextRevisionDraft = String(revision ?? "");
    refresh();
  });
  return button;
}

function contextEditorRows(initiative) {
  if (!contextEditor || contextEditor.scope !== "initiative" || contextEditor.id !== initiative.id) {
    return [];
  }
  const input = el("input");
  input.type = "number";
  input.min = "1";
  input.step = "1";
  input.value = contextRevisionDraft;
  input.disabled = hasPendingActions();
  input.setAttribute("aria-label", "Decision revision");
  input.addEventListener("input", () => { contextRevisionDraft = input.value; });

  const verb = contextEditor.action === "approve" ? "Approve" : "Reject";
  const key = contextEditor.key;
  const validRevision = /^[1-9][0-9]{0,8}$/.test(contextRevisionDraft.trim());
  const send = el("button", `Send ${verb.toLowerCase()}`, "row-button");
  send.type = "button";
  send.disabled = hasPendingActions() || !validRevision;
  send.addEventListener("click", () => {
    if (send.disabled) return;
    const revision = contextRevisionDraft.trim();
    const origin = generation;
    askConfirmation(
      `${verb} decision ${contextEditor.code} at revision ${revision}? The coding agent confirms this in your chat before it applies.`,
      (isConfirmed) => {
        if (origin !== generation) return;
        if (!isConfirmed) return;
        requestAction(key, `context_${contextEditor.action}_v1`, {
          scope: contextEditor.scope,
          id: contextEditor.id,
          decision: contextEditor.code,
          revision,
        });
        contextEditor = null;
      },
    );
  });

  const cancel = el("button", "Cancel", "row-button work-secondary");
  cancel.type = "button";
  cancel.addEventListener("click", () => { contextEditor = null; refresh(); });
  const editor = el("div", null, "work-actions");
  editor.append(input, send, cancel);
  return [editor];
}

function contextActions(initiative) {
  const id = initiative.id;
  const buttons = [
    contextButton("Inspect", `context:inspect:${id}`, "context_inspect_v1",
      { scope: "initiative", kind: "evidence", id },
      `Re-check the context evidence for initiative ${id}? This uses AI tokens.`),
    contextButton("Link", `context:link:${id}`, "context_link_v1",
      { scope: "initiative", kind: "packet", id },
      `Re-link the handoff packet for initiative ${id}? This uses AI tokens.`),
  ];
  // v1 initiatives drop the decision field; approve/reject render only for a
  // legacy snapshot that still publishes one.
  const decision = initiative.decision;
  if (decision && typeof decision === "object" && typeof decision.code === "string" && decision.code) {
    buttons.push(
      decisionButton("Approve", "approve", "initiative", id, decision.code, decision.revision),
      decisionButton("Reject", "reject", "initiative", id, decision.code, decision.revision),
    );
  }
  return workActions(...buttons);
}

// The v1 context_status object, or null when the initiative predates it.
function initiativeContext(initiative) {
  const ctx = initiative && initiative.context_status;
  if (!ctx || typeof ctx !== "object" || Array.isArray(ctx)) return null;
  return ctx;
}

function initiativeRow(initiative) {
  const ctx = initiativeContext(initiative);
  const health = CONTEXT_HEALTH[ctx && ctx.health] || CONTEXT_HEALTH.unknown;
  const node = el("article", null, "task context-initiative");
  const head = el("div");
  const badge = el("span", health.label, "task-status");
  badge.dataset.tone = health.tone;
  head.append(el("span", initiative.id, "task-title"), badge);
  node.append(head);

  const meta = [];
  if (ctx && typeof ctx.freshness === "string" && ctx.freshness) {
    meta.push(`freshness ${ctx.freshness}`);
  }
  if (ctx && typeof ctx.evidence_state === "string" && ctx.evidence_state) {
    meta.push(`evidence_state ${ctx.evidence_state}`);
  }
  meta.push(contextAge(ctx && ctx.observed_at));
  if (ctx && (Number.isInteger(ctx.omission_count) || Number.isInteger(ctx.truncation_count))) {
    const counts = [];
    if (Number.isInteger(ctx.omission_count)) counts.push(`${ctx.omission_count} omitted`);
    if (Number.isInteger(ctx.truncation_count)) counts.push(`${ctx.truncation_count} truncated`);
    meta.push(counts.join(", "));
  }
  if (meta.length) node.append(el("div", meta.join(" · "), "task-meta"));

  const packets = ctx && Array.isArray(ctx.packet_refs) ? ctx.packet_refs : [];
  for (const packet of packets) {
    const line = contextPacket(packet);
    if (line) node.append(line);
  }
  node.append(...contextBlockers(ctx && ctx.dependency_blockers));
  node.append(contextActions(initiative), ...contextEditorRows(initiative));
  return node;
}

function contextCard(snapshot) {
  const initiatives = snapshot.initiatives;
  if (!Array.isArray(initiatives) || !initiatives.length) {
    return card("Context",
      muted("No context published yet. Update the coding agent to manage prerequisite evidence here."));
  }
  return card("Context", ...initiatives.map(initiativeRow));
}

function contextRecoveryWarning(snapshot) {
  if (snapshot.context_recovery_pending !== true) return null;
  const nodes = [statusText("warn", "The coding agent is checking saved run records. Queued work waits until recovery finishes.")];
  if (Array.isArray(snapshot.recovery_review)) {
    const button = (label, action, args, confirm = false) => {
      const control = el("button", label, "row-button");
      control.disabled = hasPendingActions();
      control.onclick = () => {
        const send = () => requestAction(action + (args.attempt || ""), action, args);
        if (confirm) askConfirmation("Archive this attempt as failed? Queued work may start automatically when recovery finishes.", yes => { if (yes) send(); });
        else send();
      };
      return control;
    };
    nodes.push(button("Review recovery", "review_recovery", {}));
    for (const row of snapshot.recovery_review) {
      nodes.push(muted(`Task ${row.task} · ${row.branch} · ${row.sha || "no recorded commit"} · ${row.rejected ? "push rejected" : row.stage}`));
      nodes.push(button("Recheck GitHub", "recheck_recovery", { attempt: row.attempt }));
      if (row.rejected) nodes.push(button("Record failed attempt", "record_failed_push", { attempt: row.attempt }, true));
    }
  }
  return wideCard("Context recovery", ...nodes);
}

// Nodes for the Coding window: a warning line during run recovery followed by the Context card. Old snapshots yield only the empty
// card, so the window never breaks.
function contextCards(snapshot) {
  const warning = contextRecoveryWarning(snapshot);
  const nodes = [];
  if (warning) nodes.push(warning);
  nodes.push(contextCard(snapshot));
  return nodes;
}
