import test from "node:test";
import assert from "node:assert/strict";
import {
  MISSION_LIMITS,
  addMissionNote,
  buildMissionRunMessage,
  splitMissionRunMessage,
  applyMissionRun,
  describeMissionAgent,
  describeMissionRepeat,
  describeMissionTask,
  lostMissionRun,
  missionRunBlock,
  readMissionRepeat,
  snapshotMissionRun,
  staleMissionRuns,
  summarizeMissionTask,
  updateMissionTask
} from "../src/mission-control.js";
import { resolveProviderMessageContext } from "../src/chat-context.js";
import { restoreChatJobState, serializeChatJobState } from "../src/chat-job-persistence.js";

const AT = "2026-12-30T05:00:00.000Z";

function makeDb(task = {}) {
  return {
    goals: [],
    tasks: [{ id: "task-1", title: "Fix the parser", prompt: "Fix it", status: "planned", agentId: "agent-1", agentName: "Ada", workspaceCode: "main", ...task }],
    agents: [{ id: "agent-1", name: "Ada", status: "idle", heartbeatAt: "2026-12-29T00:00:00.000Z", workspaceCode: "main" }]
  };
}
function job(status, extra = {}) {
  return { id: "job-1", traceId: "trace-1", provider: "openai", status, ...extra };
}
function run(db, status, extra, now = AT) {
  return applyMissionRun(db, "task-1", "main", snapshotMissionRun(job(status, extra)), now);
}
const runsOf = (db) => db.tasks[0].thread.filter((entry) => entry.type === "run");

test("a run moves its task from planned to running to review and keeps one thread entry", () => {
  const db = makeDb();
  run(db, "queued");
  assert.equal(db.tasks[0].status, "running");
  run(db, "starting");
  run(db, "running");
  run(db, "completed", { result: { reply: "Fixed.", usage: { prompt_tokens: 10, completion_tokens: 5 } }, gitTouchedPaths: ["src/parser.js"] });
  assert.equal(db.tasks[0].status, "review");
  assert.equal(runsOf(db).length, 1);
  const record = runsOf(db)[0].run;
  assert.equal(record.status, "completed");
  assert.equal(record.summary, "Fixed.");
  assert.equal(record.totalTokens, 15);
  assert.deepEqual(record.files, ["src/parser.js"]);
  assert.equal(record.agentId, "agent-1");
  assert.equal(db.agents[0].heartbeatAt, AT);
  assert.equal(summarizeMissionTask(db.tasks[0]).totalTokens, 15);
});

test("a question blocks the task and an answer resumes it", () => {
  const db = makeDb();
  run(db, "running");
  run(db, "needs_input", { question: { prompt: "Which branch?" } });
  assert.equal(db.tasks[0].status, "blocked");
  assert.equal(runsOf(db)[0].run.question, "Which branch?");
  assert.equal(summarizeMissionTask(db.tasks[0]).waitingForAnswer, true);
  run(db, "queued");
  assert.equal(db.tasks[0].status, "running");
  assert.equal(runsOf(db)[0].run.question, "");
});

test("failed and cancelled runs leave a clear status", () => {
  const failed = makeDb();
  run(failed, "running");
  run(failed, "failed", { error: { message: "Provider error" } });
  assert.equal(failed.tasks[0].status, "blocked");
  assert.equal(runsOf(failed)[0].run.error, "Provider error");
  const cancelled = makeDb();
  run(cancelled, "running");
  run(cancelled, "cancelled", { error: { message: "Cancelled by user" } });
  assert.equal(cancelled.tasks[0].status, "ready");
});

test("a status the user chose is not overwritten by the run", () => {
  const db = makeDb();
  run(db, "running");
  addMissionNote(db.tasks[0], { type: "blocker", text: "Waiting on access" }, AT);
  assert.equal(db.tasks[0].status, "blocked");
  run(db, "completed", { result: { reply: "Done" } });
  assert.equal(db.tasks[0].status, "blocked");
});

test("a run never reopens a closed task", () => {
  const db = makeDb({ status: "completed" });
  run(db, "running");
  run(db, "completed", { result: { reply: "Follow-up" } });
  assert.equal(db.tasks[0].status, "completed");
  assert.equal(runsOf(db).length, 1);
});

test("a task keeps running until its last live run ends", () => {
  const db = makeDb();
  run(db, "running");
  run(db, "running", { id: "job-2" });
  run(db, "completed", { result: { reply: "One" } });
  assert.equal(db.tasks[0].status, "running");
  run(db, "completed", { id: "job-2", result: { reply: "Two" } });
  assert.equal(db.tasks[0].status, "review");
});

test("late, repeated and foreign updates change nothing", () => {
  const db = makeDb();
  run(db, "running");
  assert.equal(run(db, "checkpointing"), false);
  run(db, "completed", { result: { reply: "Done" } });
  assert.equal(run(db, "running"), false);
  assert.equal(applyMissionRun(db, "task-1", "other", snapshotMissionRun(job("running", { id: "job-3" })), AT), false);
  assert.equal(applyMissionRun(db, "task-gone", "main", snapshotMissionRun(job("running")), AT), false);
  assert.equal(runsOf(db).length, 1);
});

test("runs lost by the queue are found and settled", () => {
  const db = makeDb();
  run(db, "running");
  assert.deepEqual(staleMissionRuns(db.tasks, () => job("running")), []);
  const [stale] = staleMissionRuns(db.tasks, () => undefined);
  assert.equal(stale.jobId, "job-1");
  assert.equal(applyMissionRun(db, "task-1", "main", lostMissionRun(db.tasks[0], "job-1"), AT), true);
  assert.equal(runsOf(db)[0].run.status, "failed");
  assert.equal(runsOf(db)[0].run.provider, "openai");
  assert.equal(db.tasks[0].status, "blocked");
});

test("the thread is bounded and keeps live runs", () => {
  const db = makeDb();
  run(db, "running");
  for (let index = 0; index < MISSION_LIMITS.threadEntries + 20; index += 1) addMissionNote(db.tasks[0], { text: `note ${index}` }, AT);
  assert.equal(db.tasks[0].thread.length, MISSION_LIMITS.threadEntries);
  assert.equal(runsOf(db).length, 1);
  assert.equal(db.tasks[0].thread.at(-1).text, `note ${MISSION_LIMITS.threadEntries + 19}`);
});

test("edits record what changed and reject bad input", () => {
  const task = makeDb().tasks[0];
  updateMissionTask(task, { status: "ready", agentId: "agent-2" }, { id: "agent-2", name: "Grace" }, AT);
  assert.deepEqual(task.thread.map((entry) => [entry.type, entry.from, entry.to]), [["status", "planned", "ready"], ["assignment", "Ada", "Grace"]]);
  updateMissionTask(task, { status: "ready", agentId: "agent-2" }, { id: "agent-2", name: "Grace" }, AT);
  assert.equal(task.thread.length, 2);
  assert.throws(() => updateMissionTask(task, { status: "done" }, null, AT), /invalid task status/);
  assert.throws(() => addMissionNote(task, { type: "run", text: "x" }), /note or blocker/);
  assert.throws(() => addMissionNote(task, { text: "  " }), /text is required/);
});

test("tasks saved before threads existed still work", () => {
  const task = makeDb().tasks[0];
  assert.equal(summarizeMissionTask(task).entryCount, 0);
  assert.deepEqual(describeMissionTask(task).thread, []);
});

test("agent state comes from live runs", () => {
  const db = makeDb();
  const live = job("running", { updatedAt: AT, events: [{ timestamp: "2026-12-30T05:02:00.000Z" }] });
  run(db, "running");
  const describe = (nowMs) => describeMissionAgent(db.agents[0], db.tasks, () => live, nowMs);
  const busy = describe(Date.parse("2026-12-30T05:03:00.000Z"));
  assert.equal(busy.status, "working");
  assert.equal(busy.quiet, false);
  assert.equal(busy.lastActivityAt, "2026-12-30T05:02:00.000Z");
  assert.deepEqual(busy.currentTasks, [{ id: "task-1", title: "Fix the parser" }]);
  assert.equal(describe(Date.parse("2026-12-30T05:30:00.000Z")).quiet, true);
  db.agents[0].status = "paused";
  assert.equal(describe(Date.parse(AT)).status, "paused");
});

test("helper runs show their live state over the saved copy", () => {
  const db = makeDb();
  const child = { id: "sub-1", parentId: "job-1", role: "coding", task: "Edit", status: "awaiting_approval" };
  applyMissionRun(db, "task-1", "main", snapshotMissionRun(job("completed", { result: {} }), [child]), AT);
  const shown = (live) => describeMissionTask(db.tasks[0], live).thread.find((entry) => entry.type === "run").run.children.map((item) => item.status);
  assert.deepEqual(shown([]), ["awaiting_approval"]);
  assert.deepEqual(shown([{ ...child, status: "completed" }]), ["completed"]);
});

test("the task link survives a restart", () => {
  const saved = serializeChatJobState([{ ...job("running"), workspaceCode: "main", missionTaskId: "task-1" }]);
  const [restored] = restoreChatJobState(JSON.parse(JSON.stringify(saved))).jobs;
  assert.equal(restored.missionTaskId, "task-1");
  assert.equal(restored.status, "failed");
});

test("a board run starts only on an open task with no live run and an agent that is not paused", () => {
  const db = makeDb();
  const [task] = db.tasks;
  assert.equal(missionRunBlock(task, db.agents[0]), "");
  assert.match(missionRunBlock(task, { name: "Ada", status: "paused" }), /Ada is paused/);
  run(db, "running");
  assert.match(missionRunBlock(task, db.agents[0]), /already has a run/);
  assert.match(missionRunBlock({ status: "completed" }, null), /is completed/);
});

test("a board run message carries the role, prompt, notes, last result and instructions", () => {
  const db = makeDb();
  const [task] = db.tasks;
  assert.equal(buildMissionRunMessage(task, { name: "Ada", role: "engineer", description: "Owns parsing." }), "You are Ada, working as engineer. Owns parsing.\n\nTask: Fix the parser\n\nFix it");
  addMissionNote(task, { text: "Use strict mode" }, AT);
  run(db, "running");
  run(db, "completed", { result: { reply: `Start ${"x".repeat(1000)} end` } });
  const message = buildMissionRunMessage(task, null, "Only the lexer");
  assert.match(message, /^You are working as engineer\./);
  assert.match(message, /- Use strict mode/);
  assert.match(message, /Result of the previous run:\nStart x+ end/);
  assert.match(message, /Instructions for this run:\nOnly the lexer$/);
});

test("long notes keep their newest part in a board run message", () => {
  const [task] = makeDb().tasks;
  for (const text of ["a".repeat(3900), "b".repeat(3900), "newest"]) addMissionNote(task, { text }, AT);
  const message = buildMissionRunMessage(task, null);
  assert.ok(message.length < MISSION_LIMITS.contextChars + 300);
  assert.match(message, /newest/);
});

test("a long task reaches the provider whole instead of losing its middle", () => {
  const [task] = makeDb().tasks;
  task.prompt = `${"word ".repeat(1150)}NEVER TOUCH THE SCHEMA ${"word ".repeat(1150)}`.trim();
  addMissionNote(task, { text: "n".repeat(3900) }, AT);
  const whole = buildMissionRunMessage(task, null, "i".repeat(4000));
  const limits = { messageMaxChars: 8000, contextMaxChars: 32_000, summaryMaxChars: 6000 };
  const sent = resolveProviderMessageContext({ autoCompact: true, messages: splitMissionRunMessage(whole, 8000) }, limits);
  assert.equal(sent.compaction.applied, false);
  assert.ok(sent.messages.length > 1);
  assert.ok(sent.messages.some((message) => message.content.includes("NEVER TOUCH THE SCHEMA")));
  const parts = splitMissionRunMessage(whole, 8000).map((message) => message.content.replace(/^\[Task message, part \d+ of \d+\]\n/, ""));
  assert.equal(parts.join(""), whole);
  assert.deepEqual(splitMissionRunMessage("short", 8000), [{ role: "user", content: "short" }]);
  assert.ok(splitMissionRunMessage("😀".repeat(900), 1000).every((message) => message.content.length <= 1000 && message.content.isWellFormed()));
});

test("only the newest full results are kept", () => {
  const db = makeDb();
  for (let index = 0; index < MISSION_LIMITS.fullReplies + 2; index += 1) {
    const at = new Date(Date.parse(AT) + index * 1000).toISOString();
    run(db, "running", { id: `job-${index}` }, at);
    run(db, "completed", { id: `job-${index}`, result: { reply: `reply ${index}` } }, at);
  }
  assert.deepEqual(runsOf(db).map((entry) => entry.run.reply), ["", "", "reply 2", "reply 3", "reply 4"]);
  assert.equal(runsOf(db)[0].run.summary, "reply 0");
});

test("a question keeps what is needed to answer it, and clears once answered", () => {
  const db = makeDb();
  run(db, "needs_input", { question: { id: "q-1", prompt: "Which?", details: "Pick one", choices: ["a", "b"] } });
  const record = () => runsOf(db)[0].run;
  assert.deepEqual([record().questionId, record().questionDetails, record().choices], ["q-1", "Pick one", ["a", "b"]]);
  run(db, "queued");
  assert.deepEqual([record().questionId, record().questionDetails, record().choices], ["", "", []]);
});

test("a question saved without its choices takes them from the live job", () => {
  const db = makeDb();
  run(db, "needs_input", { question: { prompt: "Which?" } });
  const question = { id: "q-1", prompt: "Which?", details: "Pick one", choices: ["a", "b"] };
  const shown = (findJob) => describeMissionTask(db.tasks[0], [], findJob).thread.find((entry) => entry.type === "run").run;
  assert.deepEqual([shown(() => ({ question })).questionId, shown(() => ({ question })).choices], ["q-1", ["a", "b"]]);
  assert.equal(shown(() => undefined).question, "Which?");
});

test("a repeat accepts only a sensible interval or a daily time", () => {
  assert.deepEqual(readMissionRepeat({ kind: "interval", intervalMinutes: 360, dailyTime: "x" }), { kind: "interval", intervalMinutes: 360, timeZone: "UTC" });
  assert.deepEqual(readMissionRepeat({ kind: "daily", dailyTime: "09:30", timeZone: "America/New_York" }), { kind: "daily", dailyTime: "09:30", timeZone: "America/New_York" });
  for (const bad of [{}, { kind: "once" }, { kind: "interval" }, { kind: "interval", intervalMinutes: 1 }, { kind: "interval", intervalMinutes: 90000 }, { kind: "daily", dailyTime: "9am" }, { kind: "daily", dailyTime: "09:30", timeZone: "Mars/Base" }]) {
    assert.throws(() => readMissionRepeat(bad));
  }
});

test("a repeat is described without its owner or internal state", () => {
  assert.equal(describeMissionRepeat(null), null);
  const shown = describeMissionRepeat({ kind: "interval", intervalMinutes: 60, enabled: true, ownerSub: "someone", workspaceCode: "main", timer: {}, lastSkipReason: "Ada is paused." });
  assert.equal(shown.lastSkipReason, "Ada is paused.");
  assert.equal("ownerSub" in shown || "timer" in shown || "workspaceCode" in shown, false);
});
