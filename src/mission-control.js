import { randomBytes } from "node:crypto";
import { isValidTimeZone } from "./agent-recipe-schedule.js";
import { normalizeTokenUsage } from "./usage-ledger.js";

// Pure helpers for Mission Control records. The server owns storage and access
// checks. Each task keeps one thread, which holds notes, blockers, status
// changes and agent runs in the order they started.

export const MISSION_TASK_STATUSES = ["planned", "ready", "running", "blocked", "review", "completed", "cancelled"];
export const MISSION_AGENT_STATUSES = ["idle", "working", "paused", "offline"];
export const MISSION_LIMITS = {
  threadEntries: 200,
  noteChars: 4000,
  summaryChars: 600,
  questionChars: 2000,
  // Board runs have no chat, so the newest results are kept in full.
  replyChars: 12_000,
  fullReplies: 3,
  instructionChars: 4000,
  contextNotes: 10,
  contextChars: 4000,
  files: 30,
  children: 12,
  quietAfterMs: 10 * 60 * 1000
};

const CLOSED_TASK_STATUSES = new Set(["completed", "cancelled"]);
const ACTIVE_RUN_STATUSES = new Set(["queued", "running", "needs_input"]);
const NOTE_TYPES = new Set(["note", "blocker"]);

function clip(value, max) {
  const text = String(value ?? "").trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function threadOf(task) {
  if (!Array.isArray(task.thread)) task.thread = [];
  return task.thread;
}

function runEntries(task) {
  return (Array.isArray(task?.thread) ? task.thread : []).filter((entry) => entry?.type === "run" && entry.run);
}

function appendEntry(task, entry, now) {
  const thread = threadOf(task);
  const item = { id: `entry-${Date.parse(now)}-${randomBytes(4).toString("hex")}`, at: now, ...entry };
  thread.push(item);
  // Drop the oldest finished entries first, so a live run always keeps its record.
  while (thread.length > MISSION_LIMITS.threadEntries) {
    const index = thread.findIndex((candidate) => !isActiveRun(candidate));
    if (index < 0) break;
    thread.splice(index, 1);
  }
  return item;
}

function setTaskStatus(task, status, now, by, reason = "") {
  if (task.status === status) return false;
  appendEntry(task, { type: "status", from: task.status, to: status, by, ...(reason ? { text: reason } : {}) }, now);
  task.status = status;
  return true;
}

export function isActiveRun(entry) {
  return entry?.type === "run" && ACTIVE_RUN_STATUSES.has(entry.run?.status);
}

export function missionRunStatus(jobStatus) {
  const status = String(jobStatus || "");
  if (["starting", "checkpointing", "running"].includes(status)) return "running";
  if (["queued", "needs_input", "completed", "failed", "cancelled"].includes(status)) return status;
  return "running";
}

function describeChild(child) {
  return {
    id: String(child?.id || ""),
    parentId: String(child?.parentId || ""),
    role: String(child?.role || "agent"),
    task: clip(child?.task, 200),
    status: String(child?.status || "")
  };
}

function describeQuestion(question) {
  return {
    question: clip(question?.prompt, MISSION_LIMITS.questionChars),
    questionId: String(question?.id || ""),
    questionDetails: clip(question?.details, MISSION_LIMITS.questionChars),
    choices: Array.isArray(question?.choices) ? question.choices.map(String) : []
  };
}

// Copies what the thread needs, because the queue drops finished jobs after a few hours.
export function snapshotMissionRun(job, children = []) {
  const status = missionRunStatus(job.status);
  const usage = status === "completed" ? normalizeTokenUsage(job.result?.usage || {}) : null;
  return {
    jobId: String(job.id || ""),
    traceId: String(job.traceId || ""),
    provider: String(job.result?.provider || job.provider || ""),
    model: String(job.result?.model || job.recovery?.model || ""),
    status,
    totalTokens: usage ? usage.totalTokens : 0,
    files: (Array.isArray(job.gitTouchedPaths) ? job.gitTouchedPaths : []).slice(0, MISSION_LIMITS.files).map(String),
    mayHaveChangedMore: Boolean(job.gitTouchAll) || (job.gitTouchedPaths?.length || 0) > MISSION_LIMITS.files,
    ...describeQuestion(status === "needs_input" ? job.question : null),
    summary: status === "completed" ? clip(job.result?.reply, MISSION_LIMITS.summaryChars) : "",
    reply: status === "completed" ? clip(job.result?.reply, MISSION_LIMITS.replyChars) : "",
    error: ["failed", "cancelled"].includes(status) ? clip(job.error?.message, MISSION_LIMITS.summaryChars) : "",
    children: children.slice(0, MISSION_LIMITS.children).map(describeChild)
  };
}

export function applyMissionRun(db, taskId, workspaceCode, snapshot, now = new Date().toISOString()) {
  const task = db.tasks.find((item) => item.id === taskId && item.workspaceCode === workspaceCode);
  if (!task || !snapshot?.jobId) return false;
  let entry = runEntries(task).find((item) => item.run.jobId === snapshot.jobId);
  const started = !entry;
  // A finished run is final, so a late update cannot reopen it.
  if (entry && !isActiveRun(entry)) return false;
  if (entry && entry.run.status === snapshot.status) return false;

  if (started) {
    entry = appendEntry(task, { type: "run", by: task.agentName || "agent", run: { agentId: task.agentId || "" } }, now);
  }
  entry.run = { ...entry.run, ...snapshot, updatedAt: now };
  const finished = !isActiveRun(entry);
  if (finished) {
    entry.run.finishedAt = now;
    const replies = runEntries(task).filter((item) => item.run.reply)
      .sort((left, right) => String(left.run.finishedAt).localeCompare(String(right.run.finishedAt)));
    for (const item of replies.slice(0, -MISSION_LIMITS.fullReplies)) item.run.reply = "";
  }

  const agent = db.agents.find((item) => item.id === entry.run.agentId && item.workspaceCode === workspaceCode);
  if (agent) agent.heartbeatAt = now;

  // A person's choice wins: runs never reopen a closed task, and later run
  // updates only move a status that tracking itself set.
  const mayMove = !CLOSED_TASK_STATUSES.has(task.status) && (started || task.status === task.trackedStatus);
  if (mayMove) {
    const active = runEntries(task).filter(isActiveRun);
    let next = "running";
    let reason = "";
    if (active.some((item) => item.run.status === "needs_input")) {
      next = "blocked";
      reason = "The agent is waiting for an answer";
    } else if (active.length === 0) {
      next = { completed: "review", failed: "blocked", cancelled: "ready" }[snapshot.status];
      reason = { completed: "The agent finished; check the result", failed: "The run failed", cancelled: "The run was cancelled" }[snapshot.status];
    }
    setTaskStatus(task, next, now, "tracking", reason);
    task.trackedStatus = next;
  }
  task.updatedAt = now;
  return true;
}

// Finds runs the thread still shows as live although the queue no longer has them live.
export function staleMissionRuns(tasks, findJob) {
  const stale = [];
  for (const task of tasks) {
    for (const entry of runEntries(task).filter(isActiveRun)) {
      const job = findJob(entry.run.jobId);
      if (!job || missionRunStatus(job.status) !== entry.run.status) {
        stale.push({ taskId: task.id, workspaceCode: task.workspaceCode, jobId: entry.run.jobId, job: job || null });
      }
    }
  }
  return stale;
}

export function lostMissionRun(task, jobId) {
  const run = runEntries(task).find((entry) => entry.run.jobId === jobId)?.run || { jobId };
  return { ...run, status: "failed", question: "", questionId: "", questionDetails: "", choices: [], error: "The queue no longer has this run, so its result is unknown." };
}

// Says why a run cannot start from the board, or returns an empty string when it can.
export function missionRunBlock(task, agent) {
  if (CLOSED_TASK_STATUSES.has(task.status)) return `This task is ${task.status}. Move it back to ready before starting a run.`;
  if (runEntries(task).some(isActiveRun)) return "This task already has a run in progress.";
  if (agent?.status === "paused") return `${agent.name} is paused. Resume it, or assign the task to another agent.`;
  return "";
}

// Unattended runs cost money, so a repeat runs at most every 15 minutes.
export function readMissionRepeat(input) {
  const kind = String(input?.kind || "").trim().toLowerCase();
  if (kind === "interval") {
    const intervalMinutes = Number(input.intervalMinutes);
    if (!Number.isInteger(intervalMinutes) || intervalMinutes < 15 || intervalMinutes > 30 * 24 * 60) {
      throw new Error("intervalMinutes must be a whole number from 15 to 43200");
    }
    return { kind, intervalMinutes, timeZone: "UTC" };
  }
  if (kind === "daily") {
    const dailyTime = String(input.dailyTime || "");
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(dailyTime)) throw new Error("dailyTime must use HH:MM");
    const timeZone = String(input.timeZone || "UTC");
    if (!isValidTimeZone(timeZone)) throw new Error("timeZone is invalid");
    return { kind, dailyTime, timeZone };
  }
  throw new Error("kind must be interval or daily");
}

export function describeMissionRepeat(schedule) {
  if (!schedule) return null;
  const { kind, intervalMinutes, dailyTime, timeZone, provider, model, toolProfile, instructions } = schedule;
  return {
    kind, intervalMinutes, dailyTime, timeZone, provider, model, toolProfile,
    instructions: instructions || "",
    enabled: Boolean(schedule.enabled),
    nextRunAt: schedule.nextRunAt || null,
    lastRunAt: schedule.lastRunAt || null,
    lastSkippedAt: schedule.lastSkippedAt || null,
    lastSkipReason: schedule.lastSkipReason || ""
  };
}

// A board run has no chat history, so the message carries what the agent needs to know.
export function buildMissionRunMessage(task, agent, instructions = "") {
  const thread = Array.isArray(task.thread) ? task.thread : [];
  const notes = thread.filter((entry) => NOTE_TYPES.has(entry?.type)).slice(-MISSION_LIMITS.contextNotes)
    .map((entry) => `- ${entry.type === "blocker" ? "Blocker: " : ""}${entry.text}`).join("\n");
  const last = runEntries(task).filter((entry) => entry.run.status === "completed").at(-1)?.run;
  const extra = clip(instructions, MISSION_LIMITS.instructionChars);
  return [
    agent ? `You are ${agent.name}, working as ${agent.role || "engineer"}.${agent.description ? ` ${agent.description}` : ""}` : `You are working as ${task.role || "engineer"}.`,
    `Task: ${task.title}`,
    task.prompt,
    notes ? `Notes on this task, oldest first:\n${notes.length > MISSION_LIMITS.contextChars ? `…${notes.slice(1 - MISSION_LIMITS.contextChars)}` : notes}` : "",
    last ? `Result of the previous run:\n${clip(last.reply || last.summary, MISSION_LIMITS.contextChars)}` : "",
    extra ? `Instructions for this run:\n${extra}` : ""
  ].filter(Boolean).join("\n\n");
}

// Chat compaction cuts the middle out of a message over the limit, which would
// drop instructions. A long message is sent whole, as several shorter ones.
export function splitMissionRunMessage(message, maxChars) {
  const header = (part, total) => `[Task message, part ${part} of ${total}]\n`;
  if (message.length <= maxChars) return [{ role: "user", content: message }];
  const room = maxChars - header(999, 999).length;
  const parts = [];
  let rest = message;
  while (rest.length > room) {
    const window = rest.slice(0, room + 1);
    const half = room / 2;
    const breakAt = ["\n\n", "\n", " "].map((mark) => window.lastIndexOf(mark)).find((index) => index > half);
    let end = breakAt ?? room;
    // Keep both halves of an emoji or other surrogate pair together.
    if (/[\uD800-\uDBFF]/.test(rest[end - 1])) end -= 1;
    parts.push(rest.slice(0, end));
    rest = rest.slice(end);
  }
  parts.push(rest);
  return parts.map((content, index) => ({ role: "user", content: header(index + 1, parts.length) + content }));
}

export function addMissionNote(task, { type, text, by }, now = new Date().toISOString()) {
  const kind = String(type || "note").trim().toLowerCase();
  const body = String(text || "").trim().slice(0, MISSION_LIMITS.noteChars);
  if (!NOTE_TYPES.has(kind)) throw new Error("thread entry type must be note or blocker");
  if (!body) throw new Error("text is required");
  const entry = appendEntry(task, { type: kind, text: body, by: by || "user" }, now);
  if (kind === "blocker" && !CLOSED_TASK_STATUSES.has(task.status)) {
    setTaskStatus(task, "blocked", now, "user");
    task.trackedStatus = "";
  }
  task.updatedAt = now;
  return entry;
}

export function updateMissionTask(task, changes, agent, now = new Date().toISOString()) {
  if (changes.status !== undefined) {
    const status = String(changes.status || "").trim().toLowerCase();
    if (!MISSION_TASK_STATUSES.includes(status)) throw new Error("invalid task status");
    setTaskStatus(task, status, now, "user");
    task.trackedStatus = "";
  }
  if (changes.title !== undefined) task.title = String(changes.title || "").trim().slice(0, 200) || task.title;
  if (changes.prompt !== undefined) task.prompt = String(changes.prompt || "").trim().slice(0, 12_000) || task.prompt;
  if (changes.agentId !== undefined && (agent?.id || "") !== (task.agentId || "")) {
    appendEntry(task, { type: "assignment", from: task.agentName || "", to: agent?.name || "", by: "user" }, now);
    task.agentId = agent?.id || "";
    task.agentName = agent?.name || "";
  }
  task.updatedAt = now;
  return task;
}

export function summarizeMissionTask(task) {
  const { thread: _thread, trackedStatus: _trackedStatus, ...summary } = task;
  const thread = Array.isArray(task.thread) ? task.thread : [];
  const runs = runEntries(task);
  const active = runs.filter(isActiveRun);
  return {
    ...summary,
    entryCount: thread.length,
    runCount: runs.length,
    activeRuns: active.length,
    waitingForAnswer: active.some((entry) => entry.run.status === "needs_input"),
    totalTokens: runs.reduce((sum, entry) => sum + Number(entry.run.totalTokens || 0), 0)
  };
}

export function describeMissionTask(task, liveChildren = [], findJob = () => null) {
  const thread = (Array.isArray(task.thread) ? task.thread : []).map((entry) => {
    if (entry.type !== "run") return entry;
    const live = liveChildren.filter((child) => child.parentId === entry.run.jobId).map(describeChild);
    const liveIds = new Set(live.map((child) => child.id));
    const children = [...live, ...(entry.run.children || []).filter((child) => !liveIds.has(child.id))];
    // Runs saved before questions kept their choices take them from the live job.
    const job = entry.run.status === "needs_input" ? findJob(entry.run.jobId) : null;
    return { ...entry, run: { ...entry.run, ...(job?.question ? describeQuestion(job.question) : {}), children } };
  });
  return { ...summarizeMissionTask(task), thread };
}

// Works out what an agent is doing from its live runs, so nobody has to press a button.
export function describeMissionAgent(agent, tasks, findJob, nowMs = Date.now()) {
  const current = [];
  let activityMs = Date.parse(agent.heartbeatAt || "") || 0;
  let runCount = 0;
  let running = false;
  let runningActivityMs = 0;
  for (const task of tasks) {
    const runs = runEntries(task).filter((entry) => entry.run.agentId === agent.id);
    runCount += runs.length;
    const active = runs.filter(isActiveRun);
    if (active.length > 0) current.push({ id: task.id, title: task.title });
    for (const entry of active) {
      const job = findJob(entry.run.jobId);
      const lastEvent = Array.isArray(job?.events) ? job.events.at(-1) : null;
      const seen = Math.max(Date.parse(job?.updatedAt || "") || 0, Date.parse(lastEvent?.timestamp || "") || 0);
      activityMs = Math.max(activityMs, seen);
      if (entry.run.status === "running") {
        running = true;
        runningActivityMs = Math.max(runningActivityMs, seen);
      }
    }
  }
  const status = agent.status === "paused" ? "paused" : current.length > 0 ? "working" : agent.status;
  return {
    ...agent,
    status,
    quiet: running && runningActivityMs > 0 && nowMs - runningActivityMs > MISSION_LIMITS.quietAfterMs,
    lastActivityAt: activityMs ? new Date(activityMs).toISOString() : null,
    currentTasks: current,
    runCount
  };
}
