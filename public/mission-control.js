const $ = (id) => document.getElementById(id);
const STORE_KEY = "raa-mission-control-v1";
let state = loadState();

function loadState() { try { const value = JSON.parse(localStorage.getItem(STORE_KEY) || "{}"); return { goals: Array.isArray(value.goals) ? value.goals : [], tasks: Array.isArray(value.tasks) ? value.tasks : [], agents: Array.isArray(value.agents) ? value.agents : [] }; } catch { return { goals: [], tasks: [], agents: [] }; } }
function saveState() { localStorage.setItem(STORE_KEY, JSON.stringify(state)); }
function esc(value) { const node = document.createElement("span"); node.textContent = String(value ?? ""); return node.innerHTML; }
function relativeTime(value) { const timestamp = Date.parse(value || ""); if (!Number.isFinite(timestamp)) return "unknown"; const minutes = Math.max(0, Math.round((Date.now() - timestamp) / 60000)); return minutes < 1 ? "just now" : `${minutes}m ago`; }
async function api(path) { const response = await fetch(path, { cache: "no-store" }); const data = await response.json(); if (!response.ok) throw new Error(data.error || `Request failed (${response.status})`); return data; }
async function apiPost(path, body) { const response = await fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }); const data = await response.json(); if (!response.ok) throw new Error(data.error || `Request failed (${response.status})`); return data; }
async function apiPatch(path, body) { const response = await fetch(path, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }); const data = await response.json(); if (!response.ok) throw new Error(data.error || `Request failed (${response.status})`); return data; }
async function refresh() {
  const [mission, jobs, schedules, subagents, usage, notifications] = await Promise.all([
    api("/api/mission-control"), api("/api/chat/jobs?limit=50"), api("/api/chat/recipe-schedules"), api("/api/chat/subagents"), api("/api/usage?period=month"), api("/api/notifications?limit=20")
  ]);
  state.goals = Array.isArray(mission.goals) ? mission.goals : state.goals;
  state.tasks = Array.isArray(mission.tasks) ? mission.tasks : state.tasks;
  state.agents = Array.isArray(mission.agents) ? mission.agents : state.agents;
  renderGoals();
  renderTasks(jobs.jobs || [], schedules.schedules || []);
  renderAgents(subagents.jobs || []);
  renderApprovals(notifications.notifications || [], subagents.jobs || []);
  renderUsage(usage);
  $("missionSummary").textContent = `${state.goals.length} goal${state.goals.length === 1 ? "" : "s"} · ${state.tasks.length} local task${state.tasks.length === 1 ? "" : "s"} · refreshed ${new Date().toLocaleTimeString()}`;
}
function renderGoals() {
  $("goalList").innerHTML = state.goals.length ? state.goals.map((goal) => `<div class="mission-item"><div><strong>${esc(goal.name)}</strong><p>${esc(goal.outcome || "No outcome defined")}</p></div><small>${state.tasks.filter((task) => task.goalId === goal.id).length} tasks</small></div>`).join("") : `<div class="mission-empty">Create a goal to give agent work a shared direction.</div>`;
}
function renderTasks(jobs, schedules) {
  const serverItems = [...jobs.map((job) => ({ title: job.requestBody?.messages?.[0]?.content || job.id, status: job.status, meta: `job · ${relativeTime(job.updatedAt || job.createdAt)}` })), ...schedules.map((schedule) => ({ title: schedule.name, status: schedule.enabled ? "scheduled" : "paused", meta: `recipe · ${schedule.kind}` }))];
  const localItems = state.tasks.map((task) => `<div class="mission-item"><div><strong>${esc(task.title)}</strong><p>${esc(task.role)} · ${esc(task.agentName || task.goalName || "Unassigned")}</p></div><select class="mission-status" data-task-id="${esc(task.id)}"><option ${task.status === "planned" ? "selected" : ""}>planned</option><option ${task.status === "ready" ? "selected" : ""}>ready</option><option ${task.status === "running" ? "selected" : ""}>running</option><option ${task.status === "blocked" ? "selected" : ""}>blocked</option><option ${task.status === "completed" ? "selected" : ""}>completed</option><option ${task.status === "cancelled" ? "selected" : ""}>cancelled</option></select><a class="btn btn-soft btn-small" href="index.html?missionTask=${encodeURIComponent(task.id)}">Open chat</a></div>`).join("");
  const remoteItems = serverItems.slice(0, 12).map((item) => `<div class="mission-item"><div><strong>${esc(String(item.title).slice(0, 120))}</strong><p>${esc(item.meta)}</p></div><span class="mission-badge">${esc(item.status)}</span></div>`).join("");
  $("taskStats").innerHTML = `<span>${state.tasks.length} planned</span><span>${jobs.filter((job) => ["running", "starting"].includes(job.status)).length} running</span><span>${schedules.filter((item) => item.enabled).length} scheduled</span>`;
  $("taskList").innerHTML = localItems + remoteItems || `<div class="mission-empty">No tasks yet.</div>`;
  document.querySelectorAll(".mission-status").forEach((select) => select.addEventListener("change", () => apiPatch(`/api/mission-control/tasks/${encodeURIComponent(select.dataset.taskId)}`, { status: select.value }).then(refresh).catch((error) => { $("missionSummary").textContent = error.message; })));
}
function renderAgents(jobs) {
  const registered = state.agents.map((agent) => `<div class="mission-item"><div><strong>${esc(agent.name)}</strong><p>${esc(agent.role)} · ${esc(agent.description || "No description")}</p></div><span class="mission-badge">${esc(agent.status)}</span><button class="btn btn-soft btn-small" data-agent-heartbeat="${esc(agent.id)}">Heartbeat</button></div>`).join("");
  const live = jobs.slice(0, 8).map((job) => `<div class="mission-item"><div><strong>${esc(job.role || "agent")}</strong><p>${esc(job.task || job.id)}</p></div><span class="mission-badge">${esc(job.status)}</span></div>`).join("");
  $("agentList").innerHTML = registered + live || `<div class="mission-empty">Register an agent or start a child run.</div>`;
  document.querySelectorAll("[data-agent-heartbeat]").forEach((button) => {
    button.addEventListener("click", () => apiPatch(`/api/mission-control/agents/${encodeURIComponent(button.dataset.agentHeartbeat)}`, { heartbeat: true, status: "idle" }).then(refresh).catch((error) => { $("missionSummary").textContent = error.message; }));
  });
}
function renderApprovals(notifications, subagents) { const pending = subagents.filter((job) => job.status === "awaiting_approval"); const notices = notifications.slice(0, 8); $("approvalList").innerHTML = pending.map((job) => `<div class="mission-item"><div><strong>Coding approval</strong><p>${esc(job.task || job.id)}</p></div><span class="mission-badge warning">pending</span></div>`).join("") + notices.map((item) => `<div class="mission-item"><div><strong>${esc(item.level || "notice")}</strong><p>${esc(item.message)}</p></div><small>${relativeTime(item.timestamp)}</small></div>`).join("") || `<div class="mission-empty">No pending approvals or recent notifications.</div>`; }
function renderUsage(data) { const totals = data.totals || {}; $("usageSummary").innerHTML = `<div><strong>${Number(totals.totalTokens || 0).toLocaleString()}</strong><span>tokens this period</span></div><div><strong>$${Number(totals.estimatedCostUsd || 0).toFixed(2)}</strong><span>estimated cost</span></div><div><strong>${Number(totals.requests || 0).toLocaleString()}</strong><span>requests</span></div>`; }
function openGoalDialog() { $("goalDialog").showModal(); $("goalName").focus(); }
function openTaskDialog() { $("taskGoal").innerHTML = `<option value="">Unassigned</option>` + state.goals.map((goal) => `<option value="${esc(goal.id)}">${esc(goal.name)}</option>`).join(""); $("taskAgent").innerHTML = `<option value="">Unassigned</option>` + state.agents.map((agent) => `<option value="${esc(agent.id)}">${esc(agent.name)} · ${esc(agent.role)}</option>`).join(""); $("taskDialog").showModal(); $("taskTitle").focus(); }
function openAgentDialog() { $("agentDialog").showModal(); $("agentName").focus(); }
$("newGoalBtn").addEventListener("click", openGoalDialog); $("newTaskBtn").addEventListener("click", openTaskDialog); $("newAgentBtn").addEventListener("click", openAgentDialog); $("refreshBtn").addEventListener("click", () => refresh().catch((error) => { $("missionSummary").textContent = error.message; }));
$("goalForm").addEventListener("submit", async (event) => { event.preventDefault(); try { await apiPost("/api/mission-control/goals", { name: $("goalName").value.trim(), outcome: $("goalOutcome").value.trim() }); $("goalDialog").close(); await refresh(); } catch (error) { $("missionSummary").textContent = error.message; } });
$("taskForm").addEventListener("submit", async (event) => { event.preventDefault(); try { await apiPost("/api/mission-control/tasks", { title: $("taskTitle").value.trim(), prompt: $("taskPrompt").value.trim(), role: $("taskRole").value, goalId: $("taskGoal").value, agentId: $("taskAgent").value }); $("taskDialog").close(); await refresh(); } catch (error) { $("missionSummary").textContent = error.message; } });
$("agentForm").addEventListener("submit", async (event) => { event.preventDefault(); try { await apiPost("/api/mission-control/agents", { name: $("agentName").value.trim(), role: $("agentRole").value, description: $("agentDescription").value.trim() }); $("agentDialog").close(); await refresh(); } catch (error) { $("missionSummary").textContent = error.message; } });
document.querySelectorAll("[data-close-dialog]").forEach((button) => button.addEventListener("click", () => $(button.dataset.closeDialog)?.close()));
$("themeToggle").addEventListener("click", () => { const next = document.documentElement.dataset.theme === "dark" ? "light" : "dark"; document.documentElement.dataset.theme = next; localStorage.setItem("remote-ai-access-theme", next); }); document.documentElement.dataset.theme = localStorage.getItem("remote-ai-access-theme") || "light";
refresh().catch((error) => { $("missionSummary").textContent = `Unable to load Mission Control: ${error.message}`; }); setInterval(() => refresh().catch(() => {}), 15000);
