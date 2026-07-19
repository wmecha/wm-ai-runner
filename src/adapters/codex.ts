// CodexAdapter — M-003C
// Runs `codex exec` (Codex CLI non-interactive mode) as a local subprocess.
// Authentication: subscription_cli — the CLI is logged in with the machine's
// ChatGPT subscription ("codex login status" → "Logged in using ChatGPT").
// No OpenAI API key is read, injected, or required. Billing mode is
// "subscription-authenticated" — never describe this adapter as zero-cost.
//
// Contract highlights (TASK-0149 Phase 4):
// - JSONL event stream (--json) → structured progress + checkpoints
// - thread.started thread_id = the CLI execution-session id; reported back so
//   Task Ops can associate it with the execution session and drive
//   same-session revision via `codex exec resume <thread_id>`
// - repo jobs run on an isolated git branch inside a dedicated worktree
// - bounded context package comes from the job payload; the adapter appends
//   the structured response-envelope instructions (runner response contract)
// - timeout + SIGTERM/SIGKILL cancellation; classified failures
//   (rate_limited / quota_exhausted / authentication_required / offline /
//   degraded) so the runner can fall back per executor policy
// - secrets are redacted from everything the adapter reports
// - the adapter NEVER completes the parent task — it only returns results;
//   job/attempt state is the runner's, task lifecycle is Task Ops'.

import { spawn, type ChildProcess } from 'child_process'
import { execFile } from 'child_process'
import { promisify } from 'util'
import { existsSync, readFileSync, mkdirSync } from 'fs'
import { join, resolve, sep } from 'path'
import { homedir } from 'os'
import { which } from '../util/which.js'
import { redactSecrets } from '../security.js'
import type { ExecutorAdapter, ExecutionInput, ExecutionResult } from './types.js'
import type { ClaimedJob } from '../protocol.js'

const execFileP = promisify(execFile)

// ── Availability classification (Lockdown §5) ────────────────

export type CodexAvailabilityState =
  | 'available'
  | 'rate_limited'
  | 'quota_exhausted'
  | 'authentication_required'
  | 'offline'
  | 'degraded'
  | 'unknown'

export interface CodexFailureClassification {
  state: CodexAvailabilityState
  retriable: boolean
  reason: string
}

/**
 * Classify a codex failure from exit code, stderr and JSONL error events.
 * Never infer quota exhaustion from a generic failure — unknown stays unknown.
 */
export function classifyCodexFailure(
  exitCode: number | null,
  stderr: string,
  errorEvents: string[],
): CodexFailureClassification {
  const text = `${stderr}\n${errorEvents.join('\n')}`
  const t = text.toLowerCase()

  if (/not logged in|login required|authentication|unauthorized|invalid[_ ]token|401/i.test(t)) {
    return { state: 'authentication_required', retriable: false, reason: 'CLI reports authentication failure' }
  }
  if (/usage limit|quota|plan limit|out of credits|monthly limit|weekly limit|limit reached/i.test(t)) {
    return { state: 'quota_exhausted', retriable: false, reason: 'CLI reports subscription quota exhausted' }
  }
  if (/rate.?limit|429|too many requests|slow down|please try again (later|in)/i.test(t)) {
    return { state: 'rate_limited', retriable: true, reason: 'CLI reports rate limiting' }
  }
  if (/enotfound|econnrefused|econnreset|etimedout|network error|fetch failed|dns|no internet|stream disconnected/i.test(t)) {
    return { state: 'offline', retriable: true, reason: 'Network-level failure' }
  }
  if (/requires a newer version|please upgrade|unsupported model|unknown model/i.test(t)) {
    return { state: 'degraded', retriable: false, reason: 'CLI/model version mismatch — upgrade required' }
  }
  return {
    state: 'unknown',
    retriable: exitCode !== 0,
    reason: `Unclassified failure (exit ${exitCode ?? 'null'})`,
  }
}

// ── JSONL event parsing ───────────────────────────────────────

export interface CodexRunEvents {
  threadId: string | null
  agentMessages: string[]
  errorEvents: string[]
  usage: Record<string, unknown> | null
  itemsCompleted: number
  turnCompleted: boolean
  turnFailed: boolean
}

export function newCodexRunEvents(): CodexRunEvents {
  return {
    threadId: null,
    agentMessages: [],
    errorEvents: [],
    usage: null,
    itemsCompleted: 0,
    turnCompleted: false,
    turnFailed: false,
  }
}

/** Feed one stdout line; returns a short progress note when noteworthy. */
export function ingestCodexEventLine(events: CodexRunEvents, line: string): string | null {
  const trimmed = line.trim()
  if (!trimmed.startsWith('{')) return null
  let evt: Record<string, unknown>
  try {
    evt = JSON.parse(trimmed) as Record<string, unknown>
  } catch {
    return null
  }
  const type = String(evt.type ?? '')
  switch (type) {
    case 'thread.started': {
      events.threadId = String(evt.thread_id ?? '') || null
      return events.threadId ? `codex session ${events.threadId}` : null
    }
    case 'turn.started':
      return 'codex turn started'
    case 'item.completed': {
      events.itemsCompleted += 1
      const item = (evt.item ?? {}) as Record<string, unknown>
      const itemType = String(item.type ?? '')
      if (itemType === 'agent_message') {
        const text = String(item.text ?? '')
        events.agentMessages.push(text)
        return `agent message (${text.length} chars)`
      }
      if (itemType === 'command_execution') {
        const cmd = String((item as { command?: unknown }).command ?? '').slice(0, 80)
        return cmd ? `ran: ${cmd}` : 'command executed'
      }
      if (itemType === 'file_change' || itemType === 'patch_apply') {
        return 'files changed'
      }
      return `item completed (${itemType || 'unknown'})`
    }
    case 'turn.completed': {
      events.turnCompleted = true
      events.usage = (evt.usage as Record<string, unknown>) ?? null
      return 'codex turn completed'
    }
    case 'turn.failed': {
      events.turnFailed = true
      events.errorEvents.push(JSON.stringify(evt.error ?? evt))
      return 'codex turn FAILED'
    }
    case 'error': {
      events.errorEvents.push(String(evt.message ?? JSON.stringify(evt)))
      return 'codex error event'
    }
    default:
      return null
  }
}

// ── Structured response envelope (runner response contract) ──

export interface CodexEnvelope {
  message: string
  proposed_actions: unknown[]
  questions: unknown[]
  blockers: unknown[]
  artifacts: { title?: string; artifact_type?: string; content?: string; url?: string; metadata?: Record<string, unknown> }[]
  context_updates: unknown[]
  checkpoint: { stage: string; status: string }
  requires_human_approval: boolean
}

const ENVELOPE_INSTRUCTIONS = `
---
RESPONSE CONTRACT (mandatory): Reply with a single JSON object (no markdown fences, no prose outside it):
{
  "message": "concise user-visible summary of what you did / found",
  "proposed_actions": [ { "action": "...", "why": "..." } ],
  "questions": [ "questions only a human owner can answer" ],
  "blockers": [ "hard blockers you hit" ],
  "artifacts": [ { "title": "...", "artifact_type": "analysis_report|code_diff|specialist_output|...", "content": "full artifact body (markdown)" } ],
  "context_updates": [ "facts worth persisting to the task context" ],
  "checkpoint": { "stage": "conversation|implementation|verification", "status": "completed|blocked|needs_input" },
  "requires_human_approval": false
}
Never claim work you did not do. Never mark anything completed that you cannot evidence. If required inputs are missing, say exactly what is needed in "questions" and set checkpoint.status="needs_input".`

/** Parse the final agent message as the structured envelope; tolerate fences. */
export function parseCodexEnvelope(lastMessage: string): { envelope: CodexEnvelope; structured: boolean } {
  const stripped = lastMessage
    .replace(/^\s*```(?:json)?\s*/i, '')
    .replace(/\s*```\s*$/i, '')
    .trim()
  const start = stripped.indexOf('{')
  const end = stripped.lastIndexOf('}')
  if (start >= 0 && end > start) {
    try {
      const parsed = JSON.parse(stripped.slice(start, end + 1)) as Partial<CodexEnvelope>
      if (typeof parsed.message === 'string') {
        return {
          structured: true,
          envelope: {
            message: parsed.message,
            proposed_actions: Array.isArray(parsed.proposed_actions) ? parsed.proposed_actions : [],
            questions: Array.isArray(parsed.questions) ? parsed.questions : [],
            blockers: Array.isArray(parsed.blockers) ? parsed.blockers : [],
            artifacts: Array.isArray(parsed.artifacts) ? parsed.artifacts : [],
            context_updates: Array.isArray(parsed.context_updates) ? parsed.context_updates : [],
            checkpoint:
              parsed.checkpoint && typeof parsed.checkpoint === 'object'
                ? { stage: String((parsed.checkpoint as { stage?: unknown }).stage ?? 'conversation'), status: String((parsed.checkpoint as { status?: unknown }).status ?? 'completed') }
                : { stage: 'conversation', status: 'completed' },
            requires_human_approval: parsed.requires_human_approval === true,
          },
        }
      }
    } catch {
      // fall through to unstructured wrap
    }
  }
  return {
    structured: false,
    envelope: {
      message: lastMessage.trim(),
      proposed_actions: [],
      questions: [],
      blockers: [],
      artifacts: [],
      context_updates: [],
      checkpoint: { stage: 'conversation', status: 'completed' },
      requires_human_approval: false,
    },
  }
}

// ── Prompt building (bounded context package) ────────────────

export function buildCodexPrompt(job: ClaimedJob): string {
  const payload = job.payload ?? {}
  // Explicit bounded context package wins (Phase 6 builds these).
  const explicit = payload.prompt ?? payload.context_package_text
  const base = explicit
    ? String(explicit)
    : composeFallbackPrompt(job)
  return `${base}\n${ENVELOPE_INSTRUCTIONS}`
}

function composeFallbackPrompt(job: ClaimedJob): string {
  const p = job.payload ?? {}
  const name = String(p.task_name ?? p.taskName ?? job.task_id ?? 'Unnamed task')
  const desc = String(p.task_description ?? p.taskDescription ?? p.description ?? '')
  const notes = String(p.notes ?? p.userRequest ?? p.user_request ?? '')
  const project = String(p.project_name ?? p.projectName ?? job.project_id ?? '')
  return `You are Codex running as a governed WM & Co local executor (Cognexa Limited, Nairobi).
Execute this bounded task. Draft-only: never send external communications, never push to remotes, never mark the parent task complete.

TASK: ${name}
${desc ? `DESCRIPTION: ${desc}` : ''}
${notes ? `INSTRUCTIONS: ${notes}` : ''}
${project ? `PROJECT: ${project}` : ''}
SKILL: ${job.skill_code ?? 'general'}`
}

// ── Adapter ──────────────────────────────────────────────────

interface CodexRunOptions {
  cwd: string
  sandbox: 'read-only' | 'workspace-write' | 'danger-full-access'
  resumeThreadId: string | null
  timeoutMs: number
}

export function buildCodexArgs(opts: Pick<CodexRunOptions, 'sandbox' | 'resumeThreadId'>): string[] {
  // No --cd: the working root comes from the subprocess cwd. On Windows the
  // .cmd wrapper needs shell:true, where cmd.exe re-splits joined args — a
  // spaced path passed via --cd gets fragmented and codex fails with
  // "The system cannot find the file specified (os error 2)".
  const args = [
    'exec',
    '--skip-git-repo-check',
    '-s', opts.sandbox,
    '--json',
    '--color', 'never',
  ]
  // Global flags must come before the resume subcommand (CLI 0.144 parsing).
  if (opts.resumeThreadId) args.push('resume', opts.resumeThreadId)
  // Prompt is passed on stdin ("-" not needed; stdin is read when no prompt arg).
  return args
}

function detectConfiguredModel(): string {
  try {
    const cfg = readFileSync(join(homedir(), '.codex', 'config.toml'), 'utf8')
    const m = cfg.match(/^\s*model\s*=\s*"([^"]+)"/m)
    return m ? m[1] : 'unknown'
  } catch {
    return 'unknown'
  }
}

const DEFAULT_TIMEOUT_MS = 20 * 60 * 1000
const MIN_TIMEOUT_MS = 60 * 1000
const MAX_TIMEOUT_MS = 60 * 60 * 1000

export class CodexAdapter implements ExecutorAdapter {
  readonly code = 'local_codex'

  private codexPath: string | null = null
  private cliVersion: string | null = null
  private lastAuthCheck = 0
  private lastAuthState: { available: boolean; reason?: string } = { available: false, reason: 'not yet checked' }
  private static AUTH_CHECK_TTL_MS = 5 * 60 * 1000

  async availability(): Promise<{ available: boolean; reason?: string }> {
    this.codexPath = this.codexPath ?? (await which('codex'))
    if (!this.codexPath) {
      return { available: false, reason: '`codex` binary not found in PATH. Install the Codex CLI.' }
    }
    const now = Date.now()
    if (now - this.lastAuthCheck < CodexAdapter.AUTH_CHECK_TTL_MS) return this.lastAuthState

    try {
      const version = await this.run(this.codexPath, ['--version'], 10_000)
      this.cliVersion = version.stdout.trim() || null
      const login = await this.run(this.codexPath, ['login', 'status'], 15_000)
      const out = `${login.stdout}\n${login.stderr}`.toLowerCase()
      if (login.exitCode !== 0 || /not logged in/.test(out)) {
        this.lastAuthState = { available: false, reason: `authentication_required: ${login.stdout.trim() || login.stderr.trim()}` }
      } else {
        // subscription_cli is the approved mode; surface it in the reason for transparency
        this.lastAuthState = { available: true, reason: `auth ok (${login.stdout.trim()})` }
      }
    } catch (err) {
      this.lastAuthState = { available: false, reason: `codex CLI check failed: ${String(err)}` }
    }
    this.lastAuthCheck = now
    return this.lastAuthState
  }

  async execute(
    input: ExecutionInput,
    onProgress: (msg: string, pct?: number) => void,
  ): Promise<ExecutionResult> {
    const { job, workspaceRoot } = input
    const payload = job.payload ?? {}
    const codexPath = this.codexPath ?? (await which('codex')) ?? 'codex'

    // Resolve working directory: optional repo sub-path under the approved
    // workspace root, with traversal protection.
    let cwd = workspaceRoot
    const repoRel = typeof (payload as { repo_path?: unknown }).repo_path === 'string' ? String((payload as { repo_path?: unknown }).repo_path) : null
    if (repoRel) {
      const candidate = resolve(workspaceRoot, repoRel)
      const rootNorm = resolve(workspaceRoot)
      if (candidate !== rootNorm && !candidate.startsWith(rootNorm + sep)) {
        return this.errorResult(job, `repo_path escapes the approved workspace root: ${repoRel}`)
      }
      if (!existsSync(candidate)) {
        return this.errorResult(job, `repo_path does not exist under workspace root: ${repoRel}`)
      }
      cwd = candidate
    }

    // Repo isolation: create a dedicated worktree + branch for repository work.
    const wantsRepoWork = Boolean((payload as { repo_work?: unknown }).repo_work) && repoRel !== null
    let gitBranch: string | undefined
    let runDir = cwd
    if (wantsRepoWork) {
      const shortId = job.job_id.slice(0, 8)
      const branch = `wm/job-${shortId}`
      const worktreeDir = join(cwd, '.codex-tmp', `wm-job-${shortId}`)
      try {
        mkdirSync(join(cwd, '.codex-tmp'), { recursive: true })
        if (!existsSync(worktreeDir)) {
          await this.run('git', ['-C', cwd, 'worktree', 'add', '-b', branch, worktreeDir], 60_000)
        }
        runDir = worktreeDir
        gitBranch = branch
        onProgress(`isolated worktree ready: ${branch}`, 8)
      } catch (err) {
        return this.errorResult(job, `Failed to create isolated worktree/branch: ${redactSecrets(String(err))}`)
      }
    }

    const sandbox = wantsRepoWork ? 'workspace-write' : (String((payload as { sandbox?: unknown }).sandbox ?? 'read-only') as CodexRunOptions['sandbox'])
    const resumeThreadId = typeof (payload as { codex_thread_id?: unknown }).codex_thread_id === 'string'
      ? String((payload as { codex_thread_id?: unknown }).codex_thread_id)
      : null
    const rawTimeout = Number((payload as { timeout_ms?: unknown }).timeout_ms ?? DEFAULT_TIMEOUT_MS)
    const timeoutMs = Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, Number.isFinite(rawTimeout) ? rawTimeout : DEFAULT_TIMEOUT_MS))

    const prompt = buildCodexPrompt(job)
    const args = buildCodexArgs({ sandbox, resumeThreadId })

    onProgress(`spawning codex exec (sandbox=${sandbox}${resumeThreadId ? `, resume=${resumeThreadId.slice(0, 8)}…` : ''})`, 10)

    const events = newCodexRunEvents()
    let stderrBuf = ''
    let exitCode: number | null = null
    let timedOut = false

    try {
      const outcome = await new Promise<{ exitCode: number | null }>((resolvePromise, rejectPromise) => {
        const needsShell = process.platform === 'win32' && codexPath.toLowerCase().endsWith('.cmd')
        const proc: ChildProcess = spawn(codexPath, args, {
          cwd: runDir,
          shell: needsShell,
          env: process.env, // subscription auth lives in the CLI's own store; no API keys injected
          stdio: ['pipe', 'pipe', 'pipe'],
        })

        proc.stdin?.write(prompt, 'utf8')
        proc.stdin?.end()

        let lineBuf = ''
        let pct = 15
        proc.stdout?.on('data', (chunk: Buffer) => {
          lineBuf += chunk.toString()
          let idx: number
          while ((idx = lineBuf.indexOf('\n')) >= 0) {
            const line = lineBuf.slice(0, idx)
            lineBuf = lineBuf.slice(idx + 1)
            const note = ingestCodexEventLine(events, line)
            if (note) {
              pct = Math.min(90, pct + 4)
              onProgress(redactSecrets(note), pct)
            }
          }
        })
        proc.stderr?.on('data', (d: Buffer) => {
          stderrBuf += d.toString()
        })

        const killTimer = setTimeout(() => {
          timedOut = true
          proc.kill('SIGTERM')
          setTimeout(() => {
            if (proc.exitCode === null) proc.kill('SIGKILL')
          }, 10_000)
        }, timeoutMs)

        proc.on('close', (code) => {
          clearTimeout(killTimer)
          resolvePromise({ exitCode: code })
        })
        proc.on('error', (err) => {
          clearTimeout(killTimer)
          rejectPromise(err)
        })
      })
      exitCode = outcome.exitCode
    } catch (err) {
      return this.errorResult(job, `codex spawn failed: ${redactSecrets(String(err))}`, events.threadId)
    }

    if (timedOut) {
      return this.errorResult(
        job,
        `codex exec timed out after ${Math.round(timeoutMs / 1000)}s and was terminated. Thread ${events.threadId ?? 'unknown'} may be resumable.`,
        events.threadId,
      )
    }

    const failed = events.turnFailed || (exitCode !== 0 && !events.turnCompleted)
    if (failed) {
      const classification = classifyCodexFailure(exitCode, stderrBuf, events.errorEvents)
      const summary = redactSecrets(
        `codex failure [${classification.state}] ${classification.reason}: ${events.errorEvents.join(' | ').slice(0, 500) || stderrBuf.slice(0, 500)}`,
      )
      return {
        exitCode: exitCode ?? 1,
        logsSummary: summary,
        artifacts: [
          {
            artifact_type: 'error_log',
            title: `Codex failure — ${classification.state}`,
            content: summary,
            metadata: {
              job_id: job.job_id,
              classification: classification.state,
              retriable: classification.retriable,
              codex_thread_id: events.threadId,
              executor_metadata: this.executorMetadata(),
            },
          },
        ],
      }
    }

    // Success path: parse the structured envelope from the final message.
    const lastMessage = events.agentMessages.at(-1) ?? ''
    const { envelope, structured } = parseCodexEnvelope(lastMessage)

    // Capture git evidence for repo work.
    let gitCommit: string | undefined
    let changedFiles: string[] = []
    if (wantsRepoWork) {
      try {
        const status = await this.run('git', ['-C', runDir, 'status', '--porcelain'], 30_000)
        changedFiles = status.stdout.split('\n').filter(Boolean).map((l) => l.slice(3).trim()).slice(0, 200)
        const head = await this.run('git', ['-C', runDir, 'rev-parse', 'HEAD'], 15_000)
        gitCommit = head.stdout.trim() || undefined
      } catch {
        // evidence capture is best-effort; the worktree remains for inspection
      }
    }

    const executorMetadata = this.executorMetadata()
    const artifacts: ExecutionResult['artifacts'] = []

    for (const a of envelope.artifacts) {
      artifacts.push({
        artifact_type: String(a.artifact_type ?? 'specialist_output'),
        title: redactSecrets(String(a.title ?? `codex output — ${job.task_id ?? job.job_id}`)),
        content: redactSecrets(String(a.content ?? '')),
        url: a.url ? String(a.url) : undefined,
        metadata: { ...(a.metadata ?? {}), codex_thread_id: events.threadId, executor_metadata: executorMetadata },
      })
    }
    // Always include the envelope record so Task Ops can validate + persist the
    // structured response (questions/blockers/actions) even when no artifact
    // body was produced.
    artifacts.push({
      artifact_type: 'runner_envelope',
      title: `Codex response envelope — ${job.task_id ?? job.job_id}`,
      content: redactSecrets(JSON.stringify({ ...envelope, artifacts: envelope.artifacts.map((a) => ({ title: a.title, artifact_type: a.artifact_type })) }, null, 2)),
      metadata: {
        structured,
        codex_thread_id: events.threadId,
        usage: events.usage,
        changed_files: changedFiles,
        git_branch: gitBranch ?? null,
        git_commit: gitCommit ?? null,
        requires_human_approval: envelope.requires_human_approval,
        checkpoint: envelope.checkpoint,
        executor_metadata: executorMetadata,
      },
    })

    return {
      exitCode: 0,
      logsSummary: redactSecrets(
        `codex exec completed (thread ${events.threadId ?? 'unknown'}, ${events.itemsCompleted} items, ` +
        `${changedFiles.length} changed files${structured ? ', structured envelope' : ', unstructured output wrapped'})`,
      ),
      gitBranch,
      gitCommit,
      artifacts,
    }
  }

  private executorMetadata(): Record<string, unknown> {
    return {
      executor: 'local_codex',
      provider: 'openai',
      authentication_mode: 'subscription_cli',
      billing_mode: 'subscription',
      local_process: true,
      model: detectConfiguredModel(),
      cli_version: this.cliVersion ?? 'unknown',
    }
  }

  /** Non-secret runtime descriptor for the heartbeat auth registry. */
  describeRuntime(): Record<string, string> {
    return {
      authentication_mode: 'subscription_cli',
      billing_mode: 'subscription',
      model: detectConfiguredModel(),
      cli_version: this.cliVersion ?? 'unknown',
    }
  }

  private errorResult(job: ClaimedJob, message: string, threadId?: string | null): ExecutionResult {
    return {
      exitCode: 1,
      logsSummary: redactSecrets(message),
      artifacts: [
        {
          artifact_type: 'error_log',
          title: `Codex error — ${job.skill_code ?? 'local_codex'}`,
          content: redactSecrets(message),
          metadata: {
            job_id: job.job_id,
            codex_thread_id: threadId ?? null,
            executor_metadata: this.executorMetadata(),
          },
        },
      ],
    }
  }

  private run(bin: string, args: string[], timeoutMs: number): Promise<{ stdout: string; stderr: string; exitCode: number }> {
    return new Promise((resolvePromise, rejectPromise) => {
      const needsShell = process.platform === 'win32' && bin.toLowerCase().endsWith('.cmd')
      const proc = spawn(bin, args, { shell: needsShell, env: process.env })
      let stdout = ''
      let stderr = ''
      proc.stdout?.on('data', (d: Buffer) => { stdout += d.toString() })
      proc.stderr?.on('data', (d: Buffer) => { stderr += d.toString() })
      const timer = setTimeout(() => {
        proc.kill('SIGTERM')
        rejectPromise(new Error(`${bin} ${args[0] ?? ''} timed out after ${timeoutMs}ms`))
      }, timeoutMs)
      proc.on('close', (code) => {
        clearTimeout(timer)
        resolvePromise({ stdout, stderr, exitCode: code ?? 0 })
      })
      proc.on('error', (err) => {
        clearTimeout(timer)
        rejectPromise(err)
      })
    })
  }
}
