# wm-ai-runner

Local AI executor runner for WM Task Ops. Polls the Task Ops API for pending jobs, executes
them via registered adapters, and submits results atomically.

---

## Quick Start

```bash
npm install
cp .env.local.example .env.local   # then fill in values
npm run dev
```

---

## Environment Variables

Copy `.env.local.example` to `.env.local` and fill in:

| Variable | Description |
|----------|-------------|
| `TASK_OPS_BASE_URL` | Task Ops API base URL (e.g. `https://tasks.wallacemecha.com`) |
| `RUNNER_DEVICE_ID` | UUID returned at registration |
| `RUNNER_DEVICE_SECRET` | 64-char hex secret returned at registration (store securely, never commit) |
| `RUNNER_EXECUTOR_TYPES` | Comma-separated executor types this runner supports (e.g. `mock`) |
| `RUNNER_WORKSPACE_ROOTS` | Comma-separated absolute paths the runner is allowed to work in |
| `RUNNER_POLL_INTERVAL_MS` | How often to poll for jobs (default: 10000) |
| `RUNNER_LEASE_RENEW_INTERVAL_MS` | How often to renew the job lease (default: 60000) |
| `LOG_LEVEL` | `debug` \| `info` \| `warn` \| `error` (default: `info`) |

---

## Registration

Before the runner can claim jobs, a device must be registered and approved.

### Step 1 — Register

```bash
curl -X POST https://tasks.wallacemecha.com/api/runner/register \
  -H 'Content-Type: application/json' \
  -d '{
    "device_name": "my-runner-01",
    "executor_types": ["mock"],
    "workspace_roots": ["F:\\Cognexa Co\\02_CODE\\WM-INTERNAL"],
    "platform": "win32",
    "runner_version": "0.1.0",
    "registration_key": "<RUNNER_REGISTRATION_KEY>"
  }'
```

The response contains `device_id` and `device_secret`. **Store both immediately.**
The secret is returned once and never stored in plaintext.

### Step 2 — Approve (admin)

An administrator must approve the device before it can claim jobs:

```sql
-- Run in Supabase SQL editor
update ai_executor_devices
set
  registration_status = 'approved',
  approved_at         = now(),
  approved_by         = 'admin@wallacemecha.com'
where id = '<device_id>';
```

### Step 3 — Configure `.env.local`

```
TASK_OPS_BASE_URL=https://tasks.wallacemecha.com
RUNNER_DEVICE_ID=<device_id>
RUNNER_DEVICE_SECRET=<device_secret>
RUNNER_EXECUTOR_TYPES=mock
RUNNER_WORKSPACE_ROOTS=F:\Cognexa Co\02_CODE\WM-INTERNAL
```

### Step 4 — Start

```bash
npm run dev
```

---

## Device Lifecycle

```
registered → pending → approved → active
                               ↓ (admin suspends)
                           suspended → approved (re-activated)
                               ↓ (admin revokes)
                           revoked (terminal)
```

- **pending**: Can heartbeat, cannot claim jobs
- **approved**: Full operation
- **suspended**: All API calls rejected (403) — jobs expire and become reclaimable
- **revoked**: All API calls rejected (403) — cannot re-authenticate

---

## Key Rotation

When the device secret needs to change:

1. Contact the administrator or use the rotation SQL procedure (see the runbook)
2. Update `RUNNER_DEVICE_SECRET` in `.env.local`
3. Restart the runner

Old key is immediately rejected. Device record is not duplicated.

---

## Adapters

Adapters implement the `ExecutorAdapter` interface:

```typescript
interface ExecutorAdapter {
  readonly code: string   // must match executor_type in job
  availability(): Promise<{ available: boolean; reason?: string }>
  execute(input: ExecutionInput, onProgress: (msg: string, pct?: number) => void): Promise<ExecutionResult>
}
```

Register adapters in `src/index.ts`:

```typescript
const runner = new Runner(config, [
  new MockAdapter(),
  // new ClaudeCodeAdapter(),  // M-003B
])
```

### Mock Adapter

The `mock` executor type simulates a job without doing real work. Used for:
- End-to-end infrastructure testing
- Verifying registration, claiming, artifact submission, and completion flows
- Concurrency and lease expiry tests

### Claude Code Adapter (`local_claude_code`) — M-003B

Runs `claude -p` as a local subprocess. **Authentication: subscription_cli**
(the machine's Claude subscription). **Billing: subscription-authenticated —
not "zero cost"**; no per-call API-key billing, but work consumes the
subscription allowance.

### Codex Adapter (`local_codex`) — M-003C

Runs `codex exec` as a local subprocess. Requires Codex CLI >= 0.144
(`npm i -g @openai/codex`) logged in with the approved account
(`codex login status` must report a logged-in state — e.g. "Logged in using
ChatGPT"). **Authentication: subscription_cli. Billing:
subscription-authenticated.** No OpenAI API key is read or injected.

Behaviour:
- `--json` JSONL events drive structured progress; `thread.started.thread_id`
  is captured as the CLI execution-session id and reported in artifact
  metadata (`codex_thread_id`) for session association and same-session
  revision (`payload.codex_thread_id` → `codex exec … resume <id>`).
- Repo jobs (`payload.repo_work: true` + `payload.repo_path`) run inside an
  isolated git worktree on branch `wm/job-<id>` with `workspace-write`
  sandbox; non-repo jobs default to `read-only` sandbox.
- The prompt is the job's bounded context package (`payload.prompt`) plus a
  mandatory structured response envelope (message / proposed_actions /
  questions / blockers / artifacts / checkpoint / requires_human_approval).
  The envelope is submitted as a `runner_envelope` artifact with executor
  metadata: executor, provider, authentication_mode, billing_mode, model
  (from `~/.codex/config.toml`, else `unknown`), CLI version, local_process.
- Failures are classified (`authentication_required`, `rate_limited`,
  `quota_exhausted`, `offline`, `degraded`, `unknown`) so the runner can act
  per executor policy; quota exhaustion is never inferred from generic
  failures.
- Timeout (default 20 min, payload-overridable, clamped 1–60 min) kills the
  subprocess (SIGTERM→SIGKILL); the thread id remains resumable.
- All reported output passes secret redaction (incl. `tos_live_*` tokens).
- The adapter never completes the parent task — job state belongs to the
  runner protocol; task lifecycle stays in Task Ops behind human review.

---

## Workspace Security

The runner validates all workspace paths before executing any job:

- Paths must be absolute
- Paths must be inside an approved workspace root
- Path traversal (`../`) is rejected after `path.resolve()` normalisation
- Prefix-match tricks (`/workspace/cognexa-evil`) are rejected

Server-approved workspace roots (set by admin) take precedence over self-reported roots.

---

## Secret Redaction

`redactSecrets()` is applied to all strings before they are submitted to the API:

- Masks `sk-*`, `Bearer *`, `key=*`, `password=*`, `secret=*`, `token=*` patterns
- Applied to `logs_summary` in completion payloads
- Applied to error strings in fail payloads

Progress messages should be pre-redacted by the adapter if they may contain secrets.

---

## Scripts

```bash
npm run dev         # start with tsx watch (hot reload)
npm run build       # compile TypeScript
npm run start       # run compiled build
npm run typecheck   # type check without emitting
npm test            # run unit tests (vitest)
npm run test:watch  # watch mode
```

---

## Troubleshooting

| Symptom | Likely Cause |
|---------|-------------|
| 401 on every request | Wrong `RUNNER_DEVICE_ID` or `RUNNER_DEVICE_SECRET` |
| 403 "Device is pending" | Device not yet approved — run approval SQL |
| 403 "Device is suspended" | Admin suspended device |
| 403 "Device is revoked" | Device revoked — re-register |
| 403 "Device key has been revoked" | Key was rotated — update `.env.local` |
| `available: false, reason: "Device is pending admin approval"` | Approval SQL not run yet |
| 404 on runner endpoints | Task Ops deployment is pre-M-003A — check Vercel |
| 409 on claim | Another runner claimed the job — normal in concurrency scenarios |
| 429 on claim | Device at `max_concurrent_jobs` limit |

---

## See Also

- [M003A Live Verification Runbook](../wm-task-ops/docs/ai-execution/M003A-LIVE-VERIFICATION-RUNBOOK.md)
- [Runner Security Model](../wm-task-ops/docs/ai-execution/RUNNER-SECURITY-MODEL.md)
- [Verification Scripts](../wm-task-ops/scripts/verification/)
