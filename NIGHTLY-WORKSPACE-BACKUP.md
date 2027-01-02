# Nightly workspace Git backups

The nightly run makes two kinds of backup: a Git bundle for each workspace, and one encrypted file with the app's own data ([App data backup](#app-data-backup)).

Nightly backups are opt-in on Linux. Each published file is a standalone Git bundle at `<backup-root>/<workspace>/<UTC-date>.bundle`. Bundles contain local branch heads, including local session branches, and their reachable history. A shallow or partial workspace with missing history is skipped. Remote-tracking refs, tags, stashes, detached commits outside those branches, and uncommitted files require separate coverage. Ordinary file exports omit `.git`. The explicit Git-history option for portable workspace exports uses its existing format and restore flow.

## Configuration and migration

| Environment variable | Default | Behavior |
| --- | --- | --- |
| `ENABLE_NIGHTLY_WORKSPACE_BACKUP` | `false` | Only an explicit `true` enables the scheduler. A production environment already set to `true` will stay enabled after a code update. |
| `WORKSPACE_BACKUP_ROOT` | `<SANDBOX_ROOT>/_backups` | Existing backup destination. Use a filesystem that supports hard links and advisory `flock`. Every instance using this root shares the same lock. |
| `WORKSPACE_BACKUP_UTC_HOUR` | `3` | Runs once daily at the configured UTC hour while the service is up. |
| `WORKSPACE_BACKUP_MAX_BYTES` | `67108864` | Hard limit of 64 MiB per bundle. |
| `WORKSPACE_BACKUP_NIGHTLY_MAX_BYTES` | `268435456` | At most 256 MiB of bundle output per run, including bytes written by failed attempts. |
| `WORKSPACE_BACKUP_TIMEOUT_MS` | `60000` | At most 60 seconds per Git attempt. |
| `WORKSPACE_BACKUP_NIGHTLY_TIMEOUT_MS` | `600000` | The 10-minute deadline caps Git work across the run. |
| `WORKSPACE_BACKUP_GIT_MEMORY_BYTES` | `268435456` | Hard Linux address-space limit for each Git process. Valid tuning range is 32 to 256 MiB. |
| `WORKSPACE_BACKUP_PRUNE_OLD` | `false` | Preserves existing bundles by default. An explicit `true` restores retention pruning after a successful backup. |
| `WORKSPACE_BACKUP_RETENTION_DAYS` | `21` | Retention window when pruning is explicitly enabled. |

Numeric settings accept integers and fall back to their defaults for invalid values. Git keeps one pack thread, limits delta-compression memory, and runs under `/usr/bin/prlimit`. The nightly runner uses `/usr/bin/flock`. Both utilities are supplied by util-linux. An unfinished bundle is staged as a private `.nightly-*.partial` file. A completed bundle is published atomically and a same-day file is kept if it already exists. A crash or forced service stop can leave a staged file behind. Only completed `.bundle` files are restore candidates.

## Production runbook

### 1. Mitigate and record a baseline

On the production host, identify the unit's configuration and check the current service. Run these with the normal operator access.

```sh
sudo systemctl show remote-ai-access.service \
  -p FragmentPath -p DropInPaths -p EnvironmentFiles -p WorkingDirectory \
  -p User -p MainPID -p NRestarts -p OOMPolicy -p KillMode -p MemoryMax
sudo journalctl -u remote-ai-access.service --since '24 hours ago' --utc --no-pager
curl -fsS --max-time 5 http://127.0.0.1:8787/health
```

Use the configured listen port if it differs. Save a root-readable copy of the current environment file and both changed runtime files if present. In the effective environment, set `ENABLE_NIGHTLY_WORKSPACE_BACKUP=false` before any restart. Check the unit's environment sources for overrides of `/opt/remote-ai-access/.env`. Keep `WORKSPACE_BACKUP_PRUNE_OLD=false`. If production still runs the old code, restarting with the explicit backup disable applies the immediate mitigation.

### 2. Deploy the reviewed patch

Run `node --test tests/*.test.mjs` from a Linux or WSL checkout. The runtime patch contains `src/server.js` and the new `src/nightly-workspace-backup.js`. Stage those exact files, record their hashes, then copy them to `/opt/remote-ai-access/src/` with the existing ownership and readable modes. Preserve `.env`, workspace repositories, and backup data. A release-based deploy is also suitable when its deployment diff contains only approved changes.

```sh
cd /opt/remote-ai-access
git --version
test -x /usr/bin/prlimit && test -x /usr/bin/flock
/usr/bin/node --check src/nightly-workspace-backup.js
/usr/bin/node --check src/server.js
sudo systemctl restart remote-ai-access.service
sudo systemctl is-active remote-ai-access.service
curl -fsS --max-time 5 http://127.0.0.1:8787/health
sudo systemctl show remote-ai-access.service -p MainPID -p NRestarts -p ActiveEnterTimestamp
```

Confirm the running PID has the intended value for the backup switch. An unset switch disables backups in the patched code. In the authenticated app, `/api/tools` also reports `workspaceBackups.enabled` and `pruneOld`.

```sh
pid=$(systemctl show remote-ai-access.service -p MainPID --value)
sudo cat "/proc/$pid/environ" | tr '\0' '\n' | grep '^ENABLE_NIGHTLY_WORKSPACE_BACKUP='
```

`/proc/<pid>/environ` exposes the environment inherited at launch. For settings read later from dotenv, confirm the effective setting with `/api/tools` and the service journal.

### 3. Verify and enable a monitored run

Check free space on the configured destination and make sure the service user can write there. Use a scratch repository and test destination for the first rehearsal. When ready to run against the existing workspaces, set `ENABLE_NIGHTLY_WORKSPACE_BACKUP=true`, keep the default limits, then restart and confirm web health. The scheduler starts at the next configured UTC hour. On a December New York schedule, 03:00 UTC is 10:00 p.m. EST the preceding evening.

```sh
sudo journalctl -fu remote-ai-access.service --utc
# After the run, in a second terminal
sudo systemctl show remote-ai-access.service -p MainPID -p NRestarts
curl -fsS --max-time 5 http://127.0.0.1:8787/health
sudo journalctl -k --since '1 hour ago' --utc --no-pager | grep -Ei 'oom|out of memory|killed process'
```

The scheduler logs each workspace code, duration, exit code or signal, bytes written, and a bounded diagnostic. Check for successful bundle creation and any `timeout`, `bundle-too-large`, `git-memory-limit`, `incomplete-history`, `nightly-size-budget`, or `nightly-time-budget` skips. A run can finish with a mix of successes and skips. Investigate a skipped repository separately before changing a limit. Verify at least one new bundle in a scratch restore and confirm the service PID remains steady during the observed run.

### 4. Restore a bundle or roll back the release

Restore to a fresh repository first. For a SHA-256 source repository, initialize the scratch repository with `--object-format=sha256`.

```sh
bundle=/absolute/path/to/workspace/2026-12-09.bundle
restore=$(mktemp -d)
git init "$restore"
git -C "$restore" bundle verify "$bundle"
git -C "$restore" bundle list-heads "$bundle"
git -C "$restore" fetch --no-tags "$bundle" 'refs/heads/*:refs/remotes/nightly/*'
git -C "$restore" branch -r
# Choose the branch printed above, for example nightly/main.
git -C "$restore" switch --detach nightly/main
```

The same branch fetch works with the earlier all-refs bundles. To roll back production, keep the explicit backup disable in the effective environment, restore the saved runtime files, restart the unit, and confirm web health. Leave backup files in place.

## App data backup

Git bundles hold committed workspace files only. The app keeps its other data outside the workspaces, so the same nightly run also writes `<backup-root>/_app-state/<UTC-date>.raastate`.

| Included | Left out |
| --- | --- |
| Security Admin settings, including API keys and workspace codes | `.env`, provider keys and the backup key itself |
| Mission Control goals, tasks, threads and agents | Chats kept only in a browser. Save them to the server archive first. |
| Chat archives saved to the server, and agent run history | Uncommitted workspace files, and Git data outside local branches |
| Saved recipes and schedules | Deployment approvals, which expire within 30 minutes |
| Public share records and encrypted share snapshots | The source file of an unencrypted share, which stays in its workspace |
| Usage ledger and signed-out sessions | TG11 Accounts data and deployed sites |

This does not replace a server-level backup. A server-level backup covers `.env` and everything else on the machine. This one gives a dated, checked copy of the app's data that can be restored without the rest of the server. Both live on the same disk until the backup folder is copied elsewhere.

### Turn it on

The file holds API keys and chats, so it is only written when an encryption key is set. Without one, the run logs `encryption-key-not-set` and the workspace bundles continue as before.

| Environment variable | Default | Behavior |
| --- | --- | --- |
| `WORKSPACE_BACKUP_ENCRYPTION_KEY` | empty | At least 16 characters. Create one with `openssl rand -base64 32`. |
| `WORKSPACE_BACKUP_APP_STATE_MAX_BYTES` | `1073741824` | At most 1 GiB of app data per run, before compression. This is separate from the workspace limits. |
| `WORKSPACE_BACKUP_APP_STATE_TIMEOUT_MS` | `600000` | Stops after 10 minutes. |

`ENABLE_NIGHTLY_WORKSPACE_BACKUP`, `WORKSPACE_BACKUP_ROOT`, the UTC hour and the retention settings apply to both kinds.

**Keep a copy of the key away from the server.** A backup cannot be opened without the key it was made with. If you change the key, keep the old one for as long as you keep the older files.

After a restart, `/api/tools` reports `workspaceBackups.appData` as `ready`. Each run logs `Nightly app data backup` with a status of `ok`, `partial` or `skipped`. `partial` means the file was written, but something was over the size limit (`omitted`) or was already damaged or missing (`damaged`). Retention pruning does not run after a partial backup.

### Check or restore it

Run these from the app folder as a user that can read the backup. The key is read from `.env` or the environment. Do not put it on the command line.

```sh
backup=/absolute/path/to/_app-state/2026-12-09.raastate
node src/app-state-restore.js check "$backup"
node src/app-state-restore.js extract "$backup" /absolute/path/to/new-folder
```

`extract` checks the whole file before it writes anything, refuses a folder that has files in it, and never changes live data. The folder has the layout of `<SANDBOX_ROOT>/_admin`. If any `*_DB_PATH`, `CHAT_ARCHIVE_ROOT`, `USAGE_LEDGER_PATH` or `FILE_SHARE_DATA_ROOT` setting points elsewhere, copy that item there instead.

To put the data back, with the default paths:

```sh
restored=/absolute/path/to/new-folder
cd /opt/remote-ai-access
sudo systemctl stop remote-ai-access.service
sudo cp -a sandbox/_admin "sandbox/_admin.before-restore-$(date -u +%Y%m%dT%H%M%SZ)"
sudo cp -R "$restored"/. sandbox/_admin/
sudo chown -R remote-ai-access:remote-ai-access sandbox/_admin
sudo systemctl start remote-ai-access.service
```

Old work does not start by itself after a restore. Runs that were queued are cancelled, overdue repeating schedules move to their next time, overdue one-time schedules are turned off, and Git triggers watch from the restore onward.

A restore also brings back what was removed after the backup was made. Review these before you open the app to others:

- API keys and workspace codes that were deleted or changed.
- Public shares that were revoked.
- Sessions that were signed out since. Change `TG11_OIDC_SESSION_SECRET` to end all TG11 sessions.

Encrypted shares and saved share links also need the same `FILE_SHARE_ENCRYPTION_SECRET` as before.

## systemd containment

Keep the Node unit's existing memory settings for this rollout. A `MemoryMax` on `remote-ai-access.service` would apply to the shared cgroup, where a cgroup OOM can stop or restart the web service. The Git address-space limit is inherited by the packer and makes allocations fail inside the backup process. It is per process. If aggregate cgroup containment is needed, run the backup in its own systemd unit with its own `MemoryMax`, with the in-app scheduler disabled. Check that the current unit uses `KillMode=control-group` so service shutdown also terminates any active Git subprocesses. [systemd resource controls](https://www.freedesktop.org/software/systemd/man/latest/systemd.resource-control.html) · [Linux process resource limits](https://man7.org/linux/man-pages/man2/getrlimit.2.html)

## Why Git could reach about 1.2 GB RSS

`git bundle create --all` walks the object history reachable from every selected ref. Remote-tracking or other auxiliary refs can add branches of history. Git's packer holds object bookkeeping, reads or maps source packs, and can retain objects and delta candidates for compression. Git's pack window memory limit is per thread and defaults to unlimited when unconfigured. Together these costs can explain the observed resident memory even when the resulting bundle is much smaller. The approximately 10.4 GB virtual size also counts mapped and reserved address space. The kernel entries identify the Git process and service but do not identify the responsible workspace or its exact allocation mix. [git-bundle](https://git-scm.com/docs/git-bundle) · [Git pack configuration](https://git-scm.com/docs/git-config#Documentation/git-config.txt-packwindowMemory)
