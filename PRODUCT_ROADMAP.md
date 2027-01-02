# Product Roadmap

This roadmap tracks the requested operational features. Work should preserve workspace isolation, existing authorization checks, bounded resource use, auditability, and mobile width containment.

Status labels below mean: **deployed** is implemented and verified in production,
**partial** is a working foundation with an explicit integration or UI gap,
and **planned** has not been implemented yet.

## Next recommended slice

Deploy the hardened triggers, Git-history import, and offline recovery, then watch
the Reliability card on the Live Resource Monitor before adding deeper
parser-specific indexing. The hardening is implemented and tested locally but not
deployed yet.

## Current Delivery Batch

1. Scheduled Agent Recipes: deployed and verified
2. Share Analytics: deployed and verified
3. Git Change Center: deployed and verified
4. Live Resource Monitor: deployed and verified
5. Usage and Cost Dashboard: deployed and verified

## Priority Sequence

### 1. Agent Run Queue

Status: deployed; Git-change triggers added in this batch

- Priority ordering: urgent, high, normal, low
- Bounded concurrent execution
- Workspace pause and resume
- Reprioritize or cancel queued runs
- Inspect completed output and errors
- Durable queue persistence: queued work and completed results survive restarts; interrupted active runs remain visible without unsafe replay
- Optional per-workspace concurrency limits: deployed

### 2. Scheduled Agent Recipes

Status: deployed

- Run saved recipes once, on an interval, or daily
- Time zone aware scheduling
- Missed-run policy and overlap prevention
- Queue integration, notifications, evidence, and audit records
- Optional Git-change triggers support branch/path filters, debounce, queue integration, and audit records
- Hardening (not deployed yet): triggers compare file content per path, ignore Git failures and the recipe's own edits, back off after errors, and run after six debounce periods at the latest

### 3. File Lab Workspace Search

Status: deployed

- Embed existing workspace search in File Lab
- Filename, text, hybrid, and regular-expression modes
- Click a result to open the file and line
- Replace preview with explicit per-file acceptance

### 4. Git Change Center

Status: deployed

- Status, staged and unstaged changes, and branch switching
- Selective staging and commits
- Side-by-side diff integration
- Conflict detection and guided resolution

### 5. Workspace Activity Timeline

Status: deployed

- Unified edits, uploads, shares, snapshots, Git actions, agent jobs, tools, and failures
- Filters by workspace, trace, event type, and date
- Links to evidence, files, snapshots, and restore actions

### 6. Live Resource Monitor

Status: deployed

- CPU, memory, disk, process, Docker, queue, upload, and provider latency health
- Current and recent values with bounded history
- Threshold notifications and degraded-state summaries

### 7. Usage and Cost Dashboard

Status: deployed

- Provider/model tokens, estimated cost, latency, failures, and tool calls
- Daily and monthly views
- Per-workspace and per-trace breakdowns
- Configurable budget warnings and hard limits

### 8. Portable Workspace Bundles

Status: deployed; portable Git-history import is opt-in and bounded

- Export selected files, context, recipes, settings, snapshots, and audit history
- Password-encrypted bundles
- Import preview, conflict policy, and selective file restore
- Optional recipe and audit-history restore, with imported recipes disabled by default
- Git snapshot references remain previewable; an opt-in Git bundle can import history as remote refs without replacing `.git`
- Bundle payloads, including Git history, are capped at 25 MiB and 500 files with a bundle-only 48 MiB JSON request ceiling
- Hardening (not deployed yet): history is checked and imported before any file is written, a failed restore removes it again, and importing the same bundle twice makes no second copy
- Round trips are tested with the running app (`tests/workspace-export.test.mjs`): executable files stay executable, and links or names that a bundle cannot hold are listed instead of stopping the export

## Follow-up Features

### Interactive Human-in-the-Loop Flows

Status: deployed foundation; product-specific approval templates added in this batch

Agent workflows may pause in a durable `needs_input` state when they need a
choice, clarification, or explicit approval. The server will create a
workspace-scoped notification containing the question, optional choices, and a
stable response token. The user can answer from the notification or from the
originating chat; the answer resumes the exact workflow rather than starting a
new unrelated run. Expired questions, cancellation, and duplicate answers are
handled idempotently and every transition is audit logged. This is also the
mechanism for TDD commit approval, chaos-review findings, deployment gates, and
long-running scheduled recipes.

The durable question state, workspace notifications, inline chat answers, resume
path, and choice/approval notification surface are implemented and deployed.
The current templates cover question, clarification, choice, approval, and
deployment prompts; additional UI-specific templates remain optional polish.

### Phase 1: Agent Verification Workflows

Status: deployed foundation; semantic dependency metadata added in this batch

- TDD state machine: tests-first, bounded execution/repair attempts, captured
  stdout/stderr, and a commit-ready state only after a passing test result.
  **Deployed:** an opt-in coding-child loop executes the configured test profile,
  captures output, feeds failures back for bounded repair attempts, exposes
  `commitReady` only after a pass, and provides an explicit commit-approval UI.
- Optimizer/reviewer graph: **deployed** implementation pass followed by
  independent edge-case and security review, with explicit artifact acceptance.
- Workspace code map: **deployed** as a workspace-scoped cached `/api/files/code-map`
  index of symbols/imports/dependencies with bounded parser labels, regex
  fallback, and classified dependency edges. It skips dependency/build folders
  and large files. Full Tree-sitter indexing remains future work.
  **Implemented, not deployed yet (Jan 1, 2027):** JavaScript, TypeScript, Python,
  and Go imports resolve to the real files behind them, including tsconfig aliases,
  Python packages, and Go modules. Each file lists what it uses and what uses it,
  in File Lab and in the context given to coding subagents. Agents can query the
  links, the files a change affects, and symbols with the read-only `code_map` tool. Rust, Java, Ruby, and
  PHP imports are still listed without file links.
- No automatic commit or deployment: **done guardrail**; the existing write and Git approval gates
  remain authoritative.

### Image Search and Generation

Status: deployed

Wikimedia Commons search returns source/license metadata. Configured OpenAI, xAI, and Google image models can generate bounded workspace assets directly or through the `image` subagent role.

### Command Palette

Status: deployed

Search and launch chats, files, tools, pages, snapshots, recipes, and queue actions from one keyboard-first surface.

### Provider Comparison Mode

Status: deployed

Run one prompt against selected providers and compare output, latency, token use, estimated cost, and tool evidence.

### PWA and Offline Shell

Status: deployed; offline draft recovery included

Installable UI shell, offline fallback, cached static assets, explicit offline
status, and seven-day workspace-scoped unsent draft recovery are deployed. API
actions remain network-only and are not silently queued.

Correction (Dec 30, 2026): the deployed page never registers its service worker,
because the Content Security Policy blocks the inline script that does it, so
offline start does not work in production. The fix is implemented but not
deployed yet.

### Share Analytics

Status: deployed

Views, downloads, last access, expiration warnings, revocation, and one-click expiry extension.

### Agent Organization / Mission Control

Status: partial; optional Paperclip-inspired orchestration mode with server-backed goals, tasks, and agent registry

Provide a separate page for organizing ongoing work across multiple agents without
changing the normal Chat, Design Lab, or File Lab workflows. The first version
should build on RAA's existing queue, schedules, subagents, approvals, workspaces,
notifications, audit trail, and usage ledger rather than duplicating the entire
Paperclip server.

- Goal, project, and task hierarchy
- Agent registry with roles such as researcher, engineer, reviewer, and manager
- Assignment, delegation, heartbeat, and recurring-task controls
- Task threads linking plans, chats, blockers, files, artifacts, tests, and Git changes
- Budget, usage, approval, and pause controls at the task and agent level
- Links back into Chat, Design Lab, File Lab, and Git Change Center
- Optional adapter boundary for Paperclip or other external orchestration systems later
- Preserve RAA's workspace ownership, explicit approvals, bounded tools, and no-automatic-commit guardrails
- **Implemented foundation:** server-backed goal/task persistence, workspace ownership filtering, audit events, responsive Mission Control UI, persistent agent registry, task assignment/status controls, and explicit heartbeat updates. Follow-up work is listed below.
- **Implemented, not deployed yet (Dec 30, 2026):** task threads with notes, blockers, status changes, assignments, and one entry per agent run (result excerpt, files, tokens, question, error, helper runs, audit link); chats linked to a task so their queued runs update the task automatically; agent activity taken from live runs instead of a manual heartbeat; pausing an agent stops new runs on its tasks. A finished run moves its task to review, and only a person completes a task.
- **Implemented, not deployed yet (Jan 1, 2027):** starting an agent run from a task without a chat, with a choice of provider, model and tool access; answering agent questions and stopping runs in the task thread; the newest full results kept in the thread.
- **Implemented, not deployed yet (Jan 1, 2027):** repeating tasks, every few hours or daily, on the saved-recipe scheduler. A repeat is skipped, with the reason shown, while its agent is paused, its task is closed or a run is still live.
- **Follow-up:** agents handing tasks to each other, budgets and approvals per task and agent, attaching plans, artifacts and test results to a thread, and recipe runs linked to tasks.

### Reverse Engineering & Evidence Lab (REA)

Status: partial; provider registry and retention-aware evidence foundation

Add a bounded reverse-engineering workbench for understanding applications,
websites, binaries, model artifacts, and runtime behavior. REA is a strong
candidate integration because it exposes local MCP workflows, evidence-backed
findings, application/binary analysis, and RL-environment generation rather
than only returning an opaque answer. See the [REA repository](https://github.com/morluto/rea).

- Optional REA/MCP adapter behind explicit workspace enablement
- Static JavaScript/Electron, .NET, APK, binary, model-artifact, and website analysis where the required local tools exist
- Evidence bundles containing observations, limitations, hashes, and source locations
- Reviewable investigation sessions linked to Chat, Mission Control, File Lab, and Git Change Center
- Snapshot/import support for repeatable analysis without silently running unknown targets
- Sandboxed runtime capture with explicit approvals, bounded duration, filesystem scope, and network policy
- Optional RL-environment export for evaluation and training workflows
- Keep provider/runtime installation separate from the core service; review REA and dependency licenses before offering hosted commercial analysis
- **Implemented foundation:** `/api/analysis/providers` advertises bounded optional adapters for REA, Code Map, and planned GPU providers without downloading or executing third-party runtimes.

### Candidate Integrations and Local-System Additions

These projects are roadmap candidates only. They should be installed behind explicit
workspace enablement, version-pinned, license-reviewed, and kept separate from the
core service until their runtime and security boundaries are understood.

- **ICM Architect** — optional Agent Skill for turning a project into an interpretable
  folder-based context/workflow structure. Best fit: Design Lab and Mission Control
  workspace scaffolding, with approval before restructuring existing files.
- **AppFlowy** — local-first notes, wiki, database, and project workspace candidate for
  a future knowledge/productivity suite. Treat the AGPL codebase and any hosted/open-
  core boundaries separately; prefer links or an import/export adapter over embedding
  it into the core service.
- **OpenProject** — self-hosted project and portfolio management candidate for a
  future Forge/operations suite. Prefer a separately deployed GPL service with OIDC,
  scoped API access, and one-way Mission Control links rather than duplicating its
  project database inside RAA.
- **Cal.diy** — MIT-licensed self-hosted scheduling and booking candidate. Best fit:
  optional appointment pages and calendar handoffs for invited users; keep calendar
  provider credentials, webhooks, timezone handling, and public booking links outside
  the core workspace authorization boundary.
- **OpenWhispr** — local-first voice dictation and meeting-transcription candidate for
  Chat, Notes, and offline capture. Prefer on-device transcription or BYOK providers,
  with explicit microphone/recording consent, retention controls, speaker/privacy
  notices, and no default upload of audio.
- **Cap** — optional self-hosted screen-recording and share/evidence workflow for
  support, UI review, and Mission Control handoffs. Keep recordings workspace-scoped,
  expiring, access-controlled, and clearly separated from public shares; review its
  AGPL/MIT component split before redistribution.
- **Chatwoot** — optional self-hosted support inbox for a future SaaS/support layer.
  Integrate through links, webhooks, or a bounded connector rather than folding
  customer conversations into core chat; review its current community/commercial
  feature boundary, tenant isolation, retention, and OIDC support first.
- **Open Knowledge Format / OKF Memory** — portable Markdown/YAML knowledge bundles
  with provenance and freshness metadata. Best fit: workspace context export, durable
  memory import/export, Code Map context, and reviewable evidence bundles rather than
  an opaque vector-only memory store. **Implemented, not deployed yet (Jan 1, 2027):**
  the Context Manager exports the entries of a scope as an OKF v0.3 zip and imports
  notes from a zip or Markdown files after a preview.
- **Taste Skill / World Taste** — local design and browser-check skills. Best fit:
  optional UI/3D quality gates for Design Lab, File Lab previews, and future browser
  sandbox verification. Keep reference fetching and screenshots bounded to the local
  workspace.
- **SolidCraft** — optional local/hosted 3D CAD workflow through its browser UI and
  MCP surface. Best fit: a future 3D/geometry provider in the creative-tools suite,
  isolated from the core Node process and enabled only where the required runtime is
  available.
- **ARTEX** — local-system security/evidence lab candidate. Its planner/worker graphs,
  evidence-linked findings, approvals, scopes, and budgets map well to RAA's security
  and evidence model, but it should remain self-hosted/local first. Do not expose it
  as a SaaS adapter until its active scanning, egress, tenant isolation, and AGPL
  obligations have been reviewed.
- **Proxmox VE Community Helper Scripts** — forge-foundation reference for provisioning
  repeatable VMs/containers. Use as infrastructure documentation and operator tooling,
  never as agent-executable workspace code or an automatic production deploy path.
- **Sidero Metal** — bare-metal Talos/Kubernetes provisioning and Cluster API reference
  for a future Forge Foundation or physical-server fleet layer. Keep this as an
  infrastructure design/reference item, not an agent-executable deployment path:
  provisioning needs explicit operator approval, isolated credentials, inventory and
  network boundaries, rollback, and per-cluster audit records. The upstream project
  is MPL-2.0 and is no longer actively developed; evaluate the maintained Sidero
  Omni/Bare-Metal Infrastructure Provider direction before selecting it for a new
  deployment.
- **OpenSEO** — optional SEO research provider/MCP integration for site projects. It
  should use a separately scoped DataForSEO credential, bounded spend/requests, and
  explicit user approval before rank, backlink, or competitor collection.
- **f*ck_data_brokers / Agent Garrett** — Red-level, strictly allow-listed privacy
  service for preparing, sending, tracking, and periodically following up on
  data-broker opt-out and deletion requests. Follow the Daybreak-style restricted-user
  model: no public SaaS exposure by default, explicit account/workspace grants, and
  per-request consent before sending. Best fit: a local-first Privacy Lab workflow
  with jurisdiction selection, broker/request status, evidence, reminders, and
  regulator escalation guidance. Keep personal details encrypted and workspace-scoped;
  never submit identity documents or silently click broker links/CAPTCHAs. Hosted
  automation remains a separate opt-in with privacy, retention, email-credential,
  legal, and abuse review.
- **RinDig repository collection** — review additional repositories selectively; add
  only projects with a clear local skill, provider, or infrastructure boundary rather
  than importing the whole account as a dependency set.

Additional GitHub candidates identified during the next integration pass:

- **SkyTest Agent** — optional browser-verification adapter for natural-language
  flows, Playwright execution, multi-session tests, screenshots, and logs. This is a
  strong fit for the existing Test Runner, PWA/UI checks, and evidence bundles. Keep
  browser sessions isolated and require explicit target URLs and approval for any
  authenticated or state-changing flow.
- **mnemos** — local-first MCP memory over Markdown/OKF with SQLite FTS and exact
  file/section citations. Good candidate for a read-only cited-memory provider before
  attempting semantic memory or a hosted knowledge service.
- **Agora KB** — self-hosted shared Markdown memory with MCP, a curator, harvesting,
  graph views, and Prometheus metrics. Consider for the local multi-user system only;
  it is beta and should remain opt-in with a clear data-safety/backup contract.
- **MemoryWiki** or **Litopys** — alternative local-first Markdown memory designs.
  Evaluate them against OKF compatibility, quarantine/review behavior, provenance,
  and workspace ownership before selecting one; do not add multiple memory engines to
  the core product.
- **Valefront** — MIT-licensed OpenAI-compatible gateway candidate for future provider
  routing, failover, semantic routing, local Ollama/LM Studio endpoints, and MCP. It
  could sit behind RAA's provider registry when local-model hosting begins, but must
  preserve RAA's per-workspace quotas and secret isolation.
- **Tuskira AI Agent Gateway** — security architecture reference and possible future
  MCP egress layer. Its default refusal of loopback, private, link-local, and cloud
  metadata targets maps directly to RAA's sandbox egress requirements. Prefer the
  policy ideas first; evaluate the project itself before deploying it.
- **Ledgence** or **Conductor** — durable workflow-engine references for a later
  scale-out orchestration layer. They provide checkpointing, retries, timers,
  approvals, and workflow history, but should not replace RAA's bounded queue until a
  physical server and a migration/ownership plan exist. Ledgence explicitly treats
  workers as operator-trusted rather than hostile-code sandboxes.

### Authorized Security Research Tiers

The following AI security-research projects may be useful, but they are not general
agent providers. Any future integration must be opt-in, strictly allow-listed, limited
to owned or explicitly authorized targets, isolated from production credentials, and
reviewed by a human before execution. The tier describes the required operating
boundary, not a claim that the upstream project is safe to run unattended.

- **Red tier — supervised authorized testing:** PentestGPT, Shannon white-box,
  PentestAgent, AutoPent/AutoPT, Cyber-AutoAgent, and MAPTA. These are best treated as
  scoped web/API assessment assistants with target manifests, time and network limits,
  evidence capture, and approval before exploit or state-changing steps.
- **Advanced Cyber tier — isolated research/CTF lab only:** Decepticon, Strix,
  Red-MIRROR, and any XBOW-compatible benchmark harness. Keep these on disposable
  lab networks or benchmark fixtures with synthetic secrets; no production or
  third-party target access, no unrestricted shell, and no automatic persistence.
- **Blue tier — defensive review mode:** expose only read-only source, configuration,
  log, evidence, and remediation workflows from these projects. Blue mode may explain,
  reproduce safely in a fixture, and generate patches or detections, but must not
  launch active scans or exploitation.

The benchmark comparisons circulating with these projects mix black-box and white-box
settings and are not directly comparable. Use reproducible local fixtures, signed
artifacts, and evidence-backed pass/fail criteria instead of leaderboard scores.

## Related Platform Work

- Bounded research, review, image, and approval-gated coding subagents are implemented with workspace-scoped operations, role/parent tool intersection, explicit file/directory write scopes, usage/evidence results, active cancellation, and selective artifact/context acceptance. Accepted coding artifacts hand off to Git Change Center for explicit review.
- Declarative deployment preview, action-bound one-time approvals, and root-owned static activation/rollback are deployed and verified in production. Activation uses immutable releases, fixed Apache templates, a root-owned registry, SPKI-pinned health checks, and automatic failure restoration. Next add similarly bounded Node services; do not grant agents unrestricted SSH or Cloudflare credentials. See [AGENT_DEPLOYMENT_PROFILE.md](AGENT_DEPLOYMENT_PROFILE.md).
- Queue state and Saved Recipe schedules are durable across service restarts.
- Retention controls cover audit logs, workspace backups, usage ledgers, queue results, activity timelines, and exported evidence. Configure `ACTIVITY_RETENTION_DAYS` and `EVIDENCE_RETENTION_DAYS` alongside the existing audit/usage settings.
- Nightly backups cover workspace Git branches and, when an encryption key is set, app data: settings, server chat archives, shares, schedules and Mission Control. The app data part is implemented and tested locally but not deployed yet.

## Recommended follow-on order

1. Add richer Mission Control agent registry, task threads, and heartbeat/delegation controls.
2. Parser-specific code-map edges are implemented for JavaScript, TypeScript, Python, and Go. Add other languages or a full Tree-sitter index where the dependency cost is justified.
3. Add bounded Node-service deployment support through the privileged helper when the physical server/SaaS work begins.
4. Add the optional REA execution adapter and reviewable evidence sessions behind explicit approvals.
5. Keep SaaS/multi-tenant infrastructure deferred until the physical server is ready.
