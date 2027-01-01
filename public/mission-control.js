const $ = (id) => document.getElementById(id);
const TASK_STATUSES = ["planned", "ready", "running", "blocked", "review", "completed", "cancelled"];
const CLOSED_STATUSES = ["completed", "cancelled"];
// What needs a person comes first.
const STATUS_ORDER = ["blocked", "review", "running", "ready", "planned", "completed", "cancelled"];
const STATUS_LABELS = { review: "needs review" };
const RUN_LABELS = { queued: "queued", running: "running", needs_input: "waiting for your answer", completed: "finished", failed: "failed", cancelled: "cancelled" };
const RUN_SETTINGS_KEY = "raa-mission-run-settings-v1";
const state = { goals: [], tasks: [], agents: [], openTaskId: "", waitingRun: null, config: null, shownThread: "" };
let threadRequest = 0;

function esc(value) {
  return String(value ?? "").replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);
}
function plural(count, word) { return `${count} ${word}${count === 1 ? "" : "s"}`; }
function statusLabel(status) { return STATUS_LABELS[status] || status; }
function relativeTime(value) {
  const timestamp = Date.parse(value || "");
  if (!Number.isFinite(timestamp)) return "unknown";
  const minutes = Math.max(0, Math.round((Date.now() - timestamp) / 60000));
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  return minutes < 48 * 60 ? `${Math.round(minutes / 60)}h ago` : new Date(timestamp).toLocaleDateString();
}
async function api(path, method = "GET", body) {
  const response = await fetch(path, { method, cache: "no-store", ...(body ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {}) });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || `Request failed (${response.status})`);
  return data;
}
function showError(error) { $("missionSummary").textContent = error.message; }

async function refresh() {
  // The other panels are extras: if one cannot load, the board still works and that panel says so.
  const optional = (path) => api(path).catch(() => null);
  const [mission, jobs, schedules, subagents, usage, notifications] = await Promise.all([
    api("/api/mission-control"), optional("/api/chat/jobs?limit=50"), optional("/api/chat/recipe-schedules"), optional("/api/chat/subagents"), optional("/api/usage?period=month"), optional("/api/notifications?limit=20")
  ]);
  state.goals = mission.goals || [];
  state.tasks = mission.tasks || [];
  state.agents = mission.agents || [];
  renderGoals();
  renderTasks(jobs?.jobs || [], schedules?.schedules || []);
  renderAgents(subagents?.jobs || []);
  renderApprovals(notifications?.notifications || [], subagents?.jobs || [], !notifications || !subagents);
  renderUsage(usage);
  const waiting = state.tasks.filter((task) => ["blocked", "review"].includes(task.status)).length;
  $("missionSummary").textContent = `${plural(state.goals.length, "goal")} · ${plural(state.tasks.length, "task")} · ${waiting} waiting for you · refreshed ${new Date().toLocaleTimeString()}`;
}

function renderGoals() {
  $("goalList").innerHTML = state.goals.length ? state.goals.map((goal) => {
    const tasks = state.tasks.filter((task) => task.goalId === goal.id && task.status !== "cancelled");
    const done = tasks.filter((task) => task.status === "completed").length;
    return `<div class="mission-item"><div><strong>${esc(goal.name)}</strong><p>${esc(goal.outcome || "No outcome defined")}</p></div><small>${tasks.length ? `${done} of ${tasks.length} done` : "0 tasks"}</small></div>`;
  }).join("") : `<div class="mission-empty">Create a goal to give agent work a shared direction.</div>`;
}

function repeatLabel(repeat) {
  if (!repeat?.enabled) return "";
  if (repeat.kind === "daily") return `Repeats every day at ${repeat.dailyTime} (${repeat.timeZone})`;
  const hours = repeat.intervalMinutes / 60;
  return Number.isInteger(hours) ? `Repeats every ${hours === 1 ? "hour" : `${hours} hours`}` : `Repeats every ${repeat.intervalMinutes} minutes`;
}

function statusSelect(task) {
  return `<select class="mission-status" data-task-id="${esc(task.id)}" aria-label="Status of ${esc(task.title)}">${TASK_STATUSES.map((status) => `<option value="${status}"${task.status === status ? " selected" : ""}>${esc(statusLabel(status))}</option>`).join("")}</select>`;
}

function taskItem(task) {
  const facts = [task.agentName || `${task.role}, unassigned`, task.goalName, task.waitingForAnswer ? "waiting for your answer" : "", task.runCount ? plural(task.runCount, "run") : "", repeatLabel(task.repeat)].filter(Boolean);
  const closed = CLOSED_STATUSES.includes(task.status);
  const canStart = !closed && !task.activeRuns;
  const main = task.waitingForAnswer ? "Answer" : canStart ? "Start run" : "";
  return `<div class="mission-item mission-task"><div><strong>${esc(task.title)}</strong><p>${facts.map(esc).join(" · ")}</p></div>${statusSelect(task)}${main ? `<button class="btn btn-small" type="button" data-open-thread="${esc(task.id)}"${canStart ? " data-start-run" : ""}>${main}</button>` : ""}<button class="btn btn-soft btn-small" type="button" data-open-thread="${esc(task.id)}">Thread</button><a class="btn btn-soft btn-small" href="index.html?missionTask=${encodeURIComponent(task.id)}">Open chat</a></div>`;
}

function renderTasks(jobs, schedules) {
  const sorted = [...state.tasks].sort((a, b) => STATUS_ORDER.indexOf(a.status) - STATUS_ORDER.indexOf(b.status));
  const open = sorted.filter((task) => !CLOSED_STATUSES.includes(task.status));
  const closed = sorted.filter((task) => CLOSED_STATUSES.includes(task.status));
  const closedOpen = $("taskList").querySelector("details")?.open;
  // Linked runs already show on their task.
  const other = [
    ...jobs.filter((job) => !job.missionTaskId).map((job) => ({ title: job.recovery?.prompt || job.id, status: job.status, meta: `job · ${relativeTime(job.updatedAt || job.createdAt)}` })),
    ...schedules.filter((schedule) => !schedule.missionTaskId).map((schedule) => ({ title: schedule.name, status: schedule.enabled ? "scheduled" : "paused", meta: `recipe · ${schedule.kind}` }))
  ].slice(0, 12).map((item) => `<div class="mission-item"><div><strong>${esc(String(item.title).slice(0, 120))}</strong><p>${esc(item.meta)}</p></div><span class="mission-badge">${esc(item.status)}</span></div>`).join("");
  $("taskStats").innerHTML = `<span>${open.length} open</span><span>${jobs.filter((job) => ["running", "starting", "checkpointing"].includes(job.status)).length} running</span><span>${schedules.filter((item) => item.enabled).length} scheduled</span>`;
  $("taskList").innerHTML = open.map(taskItem).join("") + other
    + (closed.length ? `<details class="mission-closed"${closedOpen ? " open" : ""}><summary>${closed.length} completed or cancelled</summary><div class="mission-list">${closed.map(taskItem).join("")}</div></details>` : "")
    || `<div class="mission-empty">No tasks yet.</div>`;
}

function renderAgents(jobs) {
  const registered = state.agents.map((agent) => {
    const paused = agent.status === "paused";
    const doing = agent.currentTasks?.length ? `On: ${agent.currentTasks.map((task) => task.title).join(", ")}` : agent.description || "No current task";
    const active = `${agent.quiet ? "no activity since" : "last active"} ${relativeTime(agent.lastActivityAt)}`;
    return `<div class="mission-item"><div><strong>${esc(agent.name)}</strong><p>${esc(agent.role)} · ${esc(doing)}</p><p>${esc(active)} · ${plural(agent.runCount || 0, "run")}</p></div><span class="mission-badge${agent.quiet || paused ? " warning" : ""}">${esc(agent.quiet && !paused ? "quiet" : agent.status)}</span><button class="btn btn-soft btn-small" type="button" data-agent-id="${esc(agent.id)}" data-agent-status="${paused ? "idle" : "paused"}">${paused ? "Resume" : "Pause"}</button></div>`;
  }).join("");
  const live = jobs.slice(0, 8).map((job) => `<div class="mission-item"><div><strong>${esc(job.role || "agent")} helper</strong><p>${esc(job.task || job.id)}</p></div><span class="mission-badge">${esc(job.status)}</span></div>`).join("");
  $("agentList").innerHTML = registered + live || `<div class="mission-empty">Register an agent or start a child run.</div>`;
}

function renderApprovals(notifications, subagents, incomplete) {
  const pending = subagents.filter((job) => job.status === "awaiting_approval");
  const notices = notifications.slice(0, 8);
  $("approvalList").innerHTML = (incomplete ? `<div class="mission-empty">Some approvals or notifications could not be loaded.</div>` : "") + pending.map((job) => `<div class="mission-item"><div><strong>Coding approval</strong><p>${esc(job.task || job.id)}</p></div><span class="mission-badge warning">pending</span></div>`).join("")
    + notices.map((item) => `<div class="mission-item"><div><strong>${esc(item.level || "notice")}</strong><p>${esc(item.message)}</p></div><small>${relativeTime(item.timestamp)}</small></div>`).join("")
    || `<div class="mission-empty">No pending approvals or recent notifications.</div>`;
}
function renderUsage(data) {
  if (!data) { $("usageSummary").innerHTML = `<p class="mission-entry-meta">Usage could not be loaded.</p>`; return; }
  const totals = data.totals || {};
  $("usageSummary").innerHTML = `<div><strong>${Number(totals.totalTokens || 0).toLocaleString()}</strong><span>tokens this period</span></div><div><strong>$${Number(totals.estimatedCostUsd || 0).toFixed(2)}</strong><span>estimated cost</span></div><div><strong>${Number(totals.requests || 0).toLocaleString()}</strong><span>requests</span></div>`;
}

function runEntry(entry) {
  const run = entry.run;
  const files = run.files || [];
  const model = [run.provider, run.model].filter(Boolean).join(" · ");
  const parts = [
    run.question ? `<p class="mission-entry-text"><strong>Question:</strong> ${esc(run.question)}</p>` : "",
    run.summary ? `<p class="mission-entry-text">${esc(run.summary)}</p>` : "",
    run.reply && run.reply !== run.summary ? `<details data-reply="${esc(run.jobId)}"><summary>Full result</summary><p class="mission-entry-text mission-entry-reply">${esc(run.reply)}</p></details>` : "",
    run.error ? `<p class="mission-entry-text mission-entry-error">${esc(run.error)}</p>` : "",
    files.length ? `<div class="mission-entry-links"><span>Files worked on:</span>${files.map((file) => `<a href="filelab.html?path=${encodeURIComponent(file)}">${esc(file)}</a>`).join("")}</div>` : "",
    run.mayHaveChangedMore ? `<p class="mission-entry-meta">This run used tools that may have changed other files.</p>` : "",
    files.length || run.mayHaveChangedMore ? `<div class="mission-entry-links"><a href="git-change-center.html">Review Git changes</a></div>` : "",
    ["queued", "running", "needs_input"].includes(run.status) ? `<div class="mission-answer"><button class="btn btn-soft btn-small danger" type="button" data-stop-run="${esc(run.jobId)}">Stop run</button></div>` : "",
    (run.children || []).length ? `<ul class="mission-children">${run.children.map((child) => `<li>${esc(child.role)} helper: ${esc(child.task)} <span class="mission-badge${child.status === "awaiting_approval" ? " warning" : ""}">${esc(child.status.replaceAll("_", " "))}</span></li>`).join("")}</ul>` : ""
  ].join("");
  const meta = [model, run.totalTokens ? `${Number(run.totalTokens).toLocaleString()} tokens` : ""].filter(Boolean).join(" · ");
  const trace = run.traceId ? `<a href="audit.html?traceId=${encodeURIComponent(run.traceId)}">Audit log</a>` : "";
  return `<li class="mission-entry mission-entry-run"><div class="mission-entry-head"><strong>${esc(entry.by)} run</strong><span class="mission-badge${["needs_input", "failed"].includes(run.status) ? " warning" : ""}">${esc(RUN_LABELS[run.status] || run.status)}</span><small>${relativeTime(entry.at)}</small></div>${meta || trace ? `<p class="mission-entry-meta">${esc(meta)}${meta && trace ? " · " : ""}${trace}</p>` : ""}${parts}</li>`;
}

function threadEntry(entry) {
  if (entry.type === "run") return runEntry(entry);
  if (entry.type === "status") {
    return `<li class="mission-entry-line">${entry.by === "tracking" ? "Moved" : "You moved it"} to <strong>${esc(statusLabel(entry.to))}</strong>${entry.text ? `. ${esc(entry.text)}.` : ""} <small>${relativeTime(entry.at)}</small></li>`;
  }
  if (entry.type === "assignment") return `<li class="mission-entry-line">${entry.to ? `Assigned to <strong>${esc(entry.to)}</strong>` : "Unassigned"} <small>${relativeTime(entry.at)}</small></li>`;
  return `<li class="mission-entry${entry.type === "blocker" ? " mission-entry-blocker" : ""}"><div class="mission-entry-head"><strong>${entry.type === "blocker" ? "Blocker" : "Note"}</strong><small>${relativeTime(entry.at)}</small></div><p class="mission-entry-text">${esc(entry.text)}</p></li>`;
}

function renderThread(task) {
  $("threadTitle").textContent = task.title;
  $("threadMeta").textContent = [statusLabel(task.status), task.goalName, plural(task.runCount, "run"), task.totalTokens ? `${Number(task.totalTokens).toLocaleString()} tokens` : ""].filter(Boolean).join(" · ");
  $("threadPrompt").textContent = task.prompt;
  $("threadChat").href = `index.html?missionTask=${encodeURIComponent(task.id)}`;
  renderAnswerBox(task);
  renderRepeatBox(task.repeat);
  renderRunBox(task);
  // Redraw only for news or a new minute, so selected text and scroll positions last.
  const shown = JSON.stringify([task.id, task.thread, Math.floor(Date.now() / 60000)]);
  if (shown === state.shownThread) return;
  state.shownThread = shown;
  const openReplies = new Set([...document.querySelectorAll("[data-reply][open]")].map((item) => item.dataset.reply));
  if (document.activeElement !== $("threadAgent")) {
    $("threadAgent").innerHTML = agentOptions();
    $("threadAgent").value = task.agentId || "";
  }
  $("threadEntries").innerHTML = task.thread.length ? [...task.thread].reverse().map(threadEntry).join("") : `<li class="mission-empty">Nothing here yet. Start a run, open the chat, or add a note.</li>`;
  document.querySelectorAll("[data-reply]").forEach((item) => { item.open = openReplies.has(item.dataset.reply); });
}

// Rebuilt only for a new question, so a refresh never wipes a half-typed answer.
function renderAnswerBox(task) {
  const run = task.thread.find((entry) => entry.type === "run" && entry.run.status === "needs_input")?.run || null;
  const changed = run?.jobId !== state.waitingRun?.jobId || run?.questionId !== state.waitingRun?.questionId;
  state.waitingRun = run;
  $("answerBox").hidden = !run;
  if (!run || !changed) return;
  const choices = run.choices || [];
  $("answerQuestion").textContent = run.question;
  $("answerDetails").textContent = run.questionDetails || "";
  $("answerChoices").innerHTML = choices.map((choice) => `<button class="btn btn-soft" type="button" data-answer="${esc(choice)}">${esc(choice)}</button>`).join("");
  $("answerChoices").hidden = choices.length === 0;
  $("answerForm").hidden = choices.length > 0;
  $("answerText").value = "";
}

function renderRepeatBox(repeat) {
  $("repeatBox").hidden = !repeat;
  if (!repeat) return;
  const when = (value) => new Date(value).toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
  $("repeatText").textContent = repeatLabel(repeat) || "Repeat is off";
  $("repeatMeta").textContent = [
    repeat.enabled && repeat.nextRunAt ? `Next: ${when(repeat.nextRunAt)}` : "",
    `${repeat.provider} · ${repeat.model} · ${repeat.toolProfile} tools`,
    repeat.lastSkipReason ? `Skipped ${when(repeat.lastSkippedAt)}: ${repeat.lastSkipReason}` : ""
  ].filter(Boolean).join(" · ");
}
function renderRunWhen() {
  const when = $("runWhen").value;
  $("runHoursField").hidden = when !== "interval";
  $("runTimeField").hidden = when !== "daily";
  $("runHours").disabled = when !== "interval";
  $("runTime").required = when === "daily";
  $("runStart").textContent = when === "once" ? "Start run" : "Save repeat";
}

function renderRunBox(task) {
  const agent = state.agents.find((item) => item.id === task.agentId);
  const closed = CLOSED_STATUSES.includes(task.status);
  const providers = state.config?.agentModeSupportedProviders || [];
  const hint = agent?.status === "paused" ? `${agent.name} is paused. Resume it or assign another agent.`
    : state.config && !providers.length ? "No provider that can run agents is configured."
      : agent ? `${agent.name} will run this.` : "";
  $("runBox").hidden = closed || task.activeRuns > 0;
  $("runHint").textContent = hint;
  $("runStart").disabled = agent?.status === "paused" || !providers.length;
}

function localTimeZone() { return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"; }
function readRunSettings() {
  try { return JSON.parse(localStorage.getItem(RUN_SETTINGS_KEY) || "{}") || {}; } catch { return {}; }
}
function agentModels(provider) {
  const config = state.config || {};
  const agentOnly = config.agentModeModelsByProvider?.[provider];
  const models = Array.isArray(agentOnly) ? agentOnly : config.allowedModelsByProvider?.[provider] || [];
  const fallback = config.defaultModelsByProvider?.[provider];
  return models.length || !fallback ? models : [fallback];
}
function renderRunModels(preferred) {
  const provider = $("runProvider").value;
  const models = agentModels(provider);
  $("runModel").innerHTML = models.map((model) => `<option value="${esc(model)}">${esc(model)}</option>`).join("");
  const choice = [preferred, state.config?.defaultModelsByProvider?.[provider]].find((model) => models.includes(model));
  if (choice) $("runModel").value = choice;
}
async function loadRunOptions() {
  state.config = await api("/api/config");
  const saved = readRunSettings();
  const providers = state.config.agentModeSupportedProviders || [];
  $("runProvider").innerHTML = providers.map((provider) => `<option value="${esc(provider)}">${esc(provider)}</option>`).join("");
  const choice = [saved.provider, state.config.defaultProvider].find((provider) => providers.includes(provider));
  if (choice) $("runProvider").value = choice;
  renderRunModels(saved.model);
  $("runTools").value = ["read-only", "standard", "full"].includes(saved.toolProfile) ? saved.toolProfile : "standard";
}

// Runs an action from the open thread, then shows the thread as it now is.
async function threadAction(action) {
  const taskId = state.openTaskId;
  $("threadError").textContent = "";
  try {
    await action(taskId);
    return true;
  } catch (error) {
    $("threadError").textContent = error.message;
    return false;
  } finally {
    await loadThread(taskId).catch(() => {});
    refresh().catch(showError);
  }
}
async function answerRun(answer) {
  const run = state.waitingRun;
  if (run && answer) await threadAction(() => api(`/api/chat/jobs/${encodeURIComponent(run.jobId)}/input`, "POST", { questionId: run.questionId, answer }));
}

async function loadThread(taskId = state.openTaskId) {
  if (!taskId) return;
  const request = ++threadRequest;
  const { task } = await api(`/api/mission-control/tasks/${encodeURIComponent(taskId)}`);
  // A slower, older answer must not replace a newer one.
  if (request === threadRequest && state.openTaskId === taskId) renderThread(task);
}
async function openThread(taskId, startRun = false) {
  state.openTaskId = taskId;
  state.waitingRun = null;
  $("runInstructions").value = "";
  $("runWhen").value = "once";
  renderRunWhen();
  $("runBox").open = startRun;
  $("threadError").textContent = "";
  $("threadText").value = "";
  try {
    await loadThread(taskId);
    if (state.openTaskId === taskId && !$("threadDialog").open) $("threadDialog").showModal();
  } catch (error) {
    state.openTaskId = "";
    showError(error);
  }
}
async function changeThread(path, method, body) {
  const taskId = state.openTaskId;
  $("threadError").textContent = "";
  try {
    const { task } = await api(`/api/mission-control/tasks/${encodeURIComponent(taskId)}${path}`, method, body);
    threadRequest += 1;
    if (state.openTaskId === taskId) renderThread(task);
    refresh().catch(showError);
    return true;
  } catch (error) {
    $("threadError").textContent = error.message;
    return false;
  }
}

function agentOptions() {
  return `<option value="">Unassigned</option>` + state.agents.map((agent) => `<option value="${esc(agent.id)}">${esc(agent.name)} · ${esc(agent.role)}${agent.status === "paused" ? " · paused" : ""}</option>`).join("");
}
function openGoalDialog() { $("goalDialog").showModal(); $("goalName").focus(); }
function openTaskDialog() {
  $("taskGoal").innerHTML = `<option value="">Unassigned</option>` + state.goals.map((goal) => `<option value="${esc(goal.id)}">${esc(goal.name)}</option>`).join("");
  $("taskAgent").innerHTML = agentOptions();
  $("taskDialog").showModal();
  $("taskTitle").focus();
}
function openAgentDialog() { $("agentDialog").showModal(); $("agentName").focus(); }
function submitForm(name, path, readBody) {
  $(`${name}Form`).addEventListener("submit", async (event) => {
    event.preventDefault();
    try {
      await api(path, "POST", readBody());
      $(`${name}Form`).reset();
      $(`${name}Dialog`).close();
      await refresh();
    } catch (error) { showError(error); }
  });
}

$("newGoalBtn").addEventListener("click", openGoalDialog);
$("newTaskBtn").addEventListener("click", openTaskDialog);
$("newAgentBtn").addEventListener("click", openAgentDialog);
$("refreshBtn").addEventListener("click", () => refresh().catch(showError));
submitForm("goal", "/api/mission-control/goals", () => ({ name: $("goalName").value.trim(), outcome: $("goalOutcome").value.trim() }));
submitForm("task", "/api/mission-control/tasks", () => ({ title: $("taskTitle").value.trim(), prompt: $("taskPrompt").value.trim(), role: $("taskRole").value, goalId: $("taskGoal").value, agentId: $("taskAgent").value }));
submitForm("agent", "/api/mission-control/agents", () => ({ name: $("agentName").value.trim(), role: $("agentRole").value, description: $("agentDescription").value.trim() }));
$("taskList").addEventListener("change", (event) => {
  const select = event.target.closest(".mission-status");
  if (select) api(`/api/mission-control/tasks/${encodeURIComponent(select.dataset.taskId)}`, "PATCH", { status: select.value }).then(refresh).catch(showError);
});
$("taskList").addEventListener("click", (event) => {
  const button = event.target.closest("[data-open-thread]");
  if (button) openThread(button.dataset.openThread, "startRun" in button.dataset);
});
$("agentList").addEventListener("click", (event) => {
  const button = event.target.closest("[data-agent-id]");
  if (button) api(`/api/mission-control/agents/${encodeURIComponent(button.dataset.agentId)}`, "PATCH", { status: button.dataset.agentStatus }).then(refresh).catch(showError);
});
$("threadForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  const type = event.submitter?.value === "blocker" ? "blocker" : "note";
  if (await changeThread("/thread", "POST", { type, text: $("threadText").value.trim() })) $("threadText").value = "";
});
$("runWhen").addEventListener("change", renderRunWhen);
$("runZone").textContent = `Time of day (${localTimeZone()})`;
$("repeatStop").addEventListener("click", () => threadAction((taskId) => api(`/api/mission-control/tasks/${encodeURIComponent(taskId)}/repeat`, "DELETE")));
$("runProvider").addEventListener("change", () => renderRunModels());
$("runForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  const settings = { provider: $("runProvider").value, model: $("runModel").value, toolProfile: $("runTools").value };
  localStorage.setItem(RUN_SETTINGS_KEY, JSON.stringify(settings));
  $("runStart").disabled = true;
  const when = $("runWhen").value;
  const request = { ...settings, instructions: $("runInstructions").value.trim() };
  const started = await threadAction((taskId) => {
    const path = `/api/mission-control/tasks/${encodeURIComponent(taskId)}`;
    if (when === "once") return api(`${path}/runs`, "POST", request);
    const timing = when === "interval" ? { intervalMinutes: Number($("runHours").value) * 60 } : { dailyTime: $("runTime").value, timeZone: localTimeZone() };
    return api(`${path}/repeat`, "PUT", { ...request, kind: when, ...timing });
  });
  if (started) { $("runInstructions").value = ""; $("runBox").open = false; }
  else $("runStart").disabled = false;
});
$("answerForm").addEventListener("submit", (event) => { event.preventDefault(); answerRun($("answerText").value.trim()); });
$("answerChoices").addEventListener("click", (event) => {
  const button = event.target.closest("[data-answer]");
  if (button) answerRun(button.dataset.answer);
});
$("threadEntries").addEventListener("click", (event) => {
  const button = event.target.closest("[data-stop-run]");
  if (!button) return;
  button.disabled = true;
  threadAction(() => api(`/api/chat/jobs/${encodeURIComponent(button.dataset.stopRun)}`, "DELETE"));
});
$("threadAgent").addEventListener("change", () => changeThread("", "PATCH", { agentId: $("threadAgent").value }));
$("threadDialog").addEventListener("close", () => { state.openTaskId = ""; });
document.querySelectorAll("[data-close-dialog]").forEach((button) => button.addEventListener("click", () => $(button.dataset.closeDialog)?.close()));
$("themeToggle").addEventListener("click", () => {
  const next = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
  document.documentElement.dataset.theme = next;
  localStorage.setItem("remote-ai-access-theme", next);
});
document.documentElement.dataset.theme = localStorage.getItem("remote-ai-access-theme") || "light";

loadRunOptions().catch(() => {});
refresh().catch((error) => { $("missionSummary").textContent = `Unable to load Mission Control: ${error.message}`; }).then(() => {
  const taskId = new URLSearchParams(window.location.search).get("task");
  if (taskId) openThread(taskId);
});
setInterval(() => {
  // Leave the board alone while someone is choosing a status.
  if (!document.activeElement?.matches?.(".mission-status")) refresh().catch(() => {});
}, 15000);
// An open thread follows its run more closely.
setInterval(() => { loadThread().catch(() => {}); }, 5000);
