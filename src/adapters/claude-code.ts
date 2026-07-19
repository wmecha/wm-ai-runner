// ClaudeCodeAdapter — M-003B
// Runs `claude -p` (Claude Code CLI headless mode) as a subprocess.
// Authentication: subscription_cli — uses the Claude subscription this
// machine is logged in with. Billing mode is "subscription-authenticated",
// NOT "zero cost": no per-call API-key billing, but the work consumes the
// subscription's usage allowance.
// The adapter receives a ClaimedJob from the runner, builds a prompt
// from the job's payload and skill_code, streams output back as progress,
// and returns the finished text as an artifact.

import { spawn } from 'child_process'
import { existsSync } from 'fs'
import { which } from '../util/which.js'
import { classifyCodexFailure } from './codex.js'
import type { ExecutorAdapter, ExecutionInput, ExecutionResult } from './types.js'
import type { ClaimedJob } from '../protocol.js'

// Specialist instruction blocks — mirrors wm-task-ops lib/agent.ts
const SPECIALIST_INSTRUCTIONS: Record<string, string> = {
  'wm-proposal': `You are a proposal specialist for WM & Co (Cognexa Limited, Nairobi, Kenya).
Draft a full proposal including: executive summary, scope of work, timeline, team, pricing placeholders, and next steps.
Be professional, specific, and client-ready. Format with clear sections.`,

  'wm-code': `You are a senior software engineer working in a WM & Co codebase.
Analyse the task, plan the changes needed, then implement them. Be precise and minimal.
If you encounter issues that block completion, document them clearly. Never push — produce a diff only.`,

  'project_admin': `You are an operations specialist for WM & Co.
Produce: task breakdown, blocker analysis, resource needs, timeline assessment, and clear next actions.`,

  'content': `You are a content strategist for WM & Co.
Produce: content plan, shoot plan/storyboard, social media breakdown, copy hooks, and production checklist.`,

  'design_deck': `You are a deck specialist for WM & Co.
Produce: slide outline, full slide-by-slide copy, visual direction notes, and speaker notes.`,

  'website': `You are a web/systems specialist for WM & Co.
Produce: dev-ready brief, functional spec, QA checklist, acceptance criteria, and integration notes.`,

  'client_communication': `You are a client communications specialist for WM & Co.
Draft a professional, concise client-facing message. Tone: confident and warm. Never send — draft only.`,

  'email_draft': `You are a communications specialist for WM & Co.
Draft an email: subject line and full body. Professional and direct. Draft only — never send.`,

  'contact_discovery': `You are a research specialist for WM & Co.
Identify relevant contacts from the provided context. Include name, role, organisation, and source. Format as a table.`,

  'finance': `You are a finance specialist for WM & Co.
Produce: finance brief, payment status summary, invoice follow-up draft, or cash flow note as appropriate.`,

  'analysis': `You are a business analyst for WM & Co.
Produce a structured analysis: facts, risks, gaps, options, and recommended next actions.`,

  'research': `You are a research specialist for WM & Co.
Produce a concise research summary: key findings, sources (if any), gaps, and recommendations.`,

  'report': `You are a reporting specialist for WM & Co.
Produce a professional executive summary or structured report with clear sections.`,

  'video_clipping': `You are a video production specialist for WM & Co.
Produce: clip plan, edit decision list (EDL), hook ideas, b-roll notes, and editor handoff checklist.`,

  'generative': `You are a generative media specialist for WM & Co.
Produce: AI image/video brief, style direction, generation parameters, and asset delivery instructions for Higgsfield.`,
}

function buildPrompt(job: ClaimedJob): string {
  const payload = job.payload ?? {}
  const skillCode = job.skill_code ?? 'project_admin'

  // Task context from payload (set by queueHermesSpecialistJob or run-specialist)
  const taskName = String(payload.task_name ?? payload.taskName ?? 'Unnamed task')
  const taskDesc = String(payload.task_description ?? payload.taskDescription ?? payload.description ?? '')
  const taskNotes = String(payload.notes ?? payload.userRequest ?? '')
  const projectName = String(payload.project_name ?? payload.projectName ?? '')
  const clientName = String(payload.client_name ?? payload.clientName ?? '')
  const assignedTo = String(payload.assigned_to ?? payload.assignedTo ?? '')
  const priority = String(payload.priority ?? 'Normal')

  // Map skill_code / task_type to instruction block
  const specialistKey = skillCode.replace('wm-', '') in SPECIALIST_INSTRUCTIONS
    ? skillCode.replace('wm-', '')
    : skillCode

  const instructions = SPECIALIST_INSTRUCTIONS[specialistKey]
    ?? SPECIALIST_INSTRUCTIONS['project_admin']

  return `${instructions}

---

TASK: ${taskName}
${taskDesc ? `DESCRIPTION: ${taskDesc}` : ''}
${taskNotes ? `EXTRA INSTRUCTIONS: ${taskNotes}` : ''}
${projectName ? `PROJECT: ${projectName}` : ''}
${clientName ? `CLIENT: ${clientName}` : ''}
${assignedTo ? `ASSIGNED TO: ${assignedTo}` : ''}
PRIORITY: ${priority}

---

Operating rules:
- Produce a complete, actionable draft. Do not say "I would" — produce the actual output.
- If required inputs are missing, state exactly what is needed and produce the best draft possible with what you have.
- Format with clear headings.
- End with: ## Next Actions (3–5 concrete next steps).
- This is draft-only — Wallace will review before anything is sent or published.`
}

export class ClaudeCodeAdapter implements ExecutorAdapter {
  readonly code = 'local_claude_code'

  private claudePath: string | null = null
  private cliVersion: string | null = null
  /** Set after an execute() classified as an auth failure: `claude auth status`
   *  can report loggedIn:true while API calls 401 (expired OAuth), so the
   *  adapter must also learn from real failures. Cleared after the cooldown
   *  so a re-login (owner action: `claude auth login`) is picked up. */
  private authFailedUntil = 0
  private static AUTH_FAILURE_COOLDOWN_MS = 10 * 60 * 1000

  async availability(): Promise<{ available: boolean; reason?: string }> {
    // Find claude binary
    this.claudePath = await which('claude')
    if (!this.claudePath) {
      return { available: false, reason: '`claude` binary not found in PATH. Install Claude Code CLI.' }
    }

    if (Date.now() < this.authFailedUntil) {
      return { available: false, reason: 'authentication_required: a recent run failed with an auth error — run `claude auth login` on this machine (owner action), or wait for the cooldown re-probe.' }
    }

    // Quick version check
    try {
      const version = await runCommand(this.claudePath, ['--version'], { timeoutMs: 5000 })
      if (!version.stdout.toLowerCase().includes('claude') && !/^\d+\.\d+/.test(version.stdout.trim())) {
        return { available: false, reason: `Unexpected version output: ${version.stdout}` }
      }
      this.cliVersion = version.stdout.trim() || null
    } catch (err) {
      return { available: false, reason: `claude --version failed: ${String(err)}` }
    }

    // Auth-status gate: catches logged-out outright. (An expired-but-cached
    // session can still pass here — the post-failure cooldown covers that.)
    try {
      const auth = await runCommand(this.claudePath, ['auth', 'status'], { timeoutMs: 10000 })
      if (/"loggedIn":\s*false|not logged in/i.test(auth.stdout + auth.stderr)) {
        return { available: false, reason: 'authentication_required: claude CLI is not logged in — run `claude auth login` (owner action).' }
      }
    } catch {
      // Older CLIs without `auth status` — fall through; execute() classifies.
    }

    return { available: true }
  }

  /** Non-secret runtime descriptor for the heartbeat auth registry. */
  describeRuntime(): Record<string, string> {
    return {
      authentication_mode: 'subscription_cli',
      billing_mode: 'subscription',
      model: 'unknown', // claude -p does not expose the configured model
      cli_version: this.cliVersion ?? 'unknown',
    }
  }

  async execute(
    input: ExecutionInput,
    onProgress: (msg: string, pct?: number) => void,
  ): Promise<ExecutionResult> {
    const { job, workspaceRoot } = input
    const claudePath = this.claudePath ?? await which('claude') ?? 'claude'

    onProgress('Building prompt from task context…', 5)
    const prompt = buildPrompt(job)

    onProgress('Spawning claude -p…', 10)

    let fullOutput = ''
    let stderrOutput = ''
    let exitCode = 0

    try {
      const result = await runClaudeP(claudePath, prompt, workspaceRoot, (chunk) => {
        fullOutput += chunk
        // Estimate progress from output length — rough heuristic
        const pct = Math.min(90, 10 + Math.floor(fullOutput.length / 40))
        onProgress(chunk.slice(0, 80).replace(/\n/g, ' '), pct)
      })
      exitCode = result.exitCode
      stderrOutput = result.stderr
      if (result.exitCode !== 0 && !fullOutput.trim()) {
        throw new Error(`claude exited ${result.exitCode}: ${result.stderr.slice(0, 300)}`)
      }
    } catch (err) {
      return {
        exitCode: 1,
        logsSummary: String(err),
        artifacts: [{
          artifact_type: 'error_log',
          title: `Error — ${job.skill_code ?? 'claude_code'}`,
          content: String(err),
          metadata: { job_id: job.job_id, skill_code: job.skill_code },
        }],
      }
    }

    // Classify failures even when the CLI printed the error to stdout and
    // exited non-zero (e.g. "API Error: 401 … OAuth token has expired") —
    // never package an auth/rate/quota error as a specialist deliverable.
    if (exitCode !== 0 || /failed to authenticate|api error: 4\d\d/i.test(fullOutput)) {
      const classification = classifyCodexFailure(exitCode, stderrOutput, [fullOutput.slice(0, 1000)])
      if (classification.state !== 'unknown' || exitCode !== 0) {
        if (classification.state === 'authentication_required') {
          this.authFailedUntil = Date.now() + ClaudeCodeAdapter.AUTH_FAILURE_COOLDOWN_MS
        }
        const summary = `claude failure [${classification.state}] ${classification.reason}: ${fullOutput.slice(0, 400)}`
        return {
          exitCode: exitCode || 1,
          logsSummary: summary,
          artifacts: [{
            artifact_type: 'error_log',
            title: `Claude failure — ${classification.state}`,
            content: summary,
            metadata: {
              job_id: job.job_id,
              classification: classification.state,
              retriable: classification.retriable,
              skill_code: job.skill_code,
            },
          }],
        }
      }
    }

    onProgress('Output complete — packaging artifact…', 95)

    // Determine artifact type from skill
    const artifactType = artifactTypeFor(job.skill_code ?? 'project_admin')

    return {
      exitCode,
      logsSummary: `claude -p completed (${fullOutput.length} chars output)`,
      artifacts: [{
        artifact_type: artifactType,
        title: buildTitle(job),
        content: fullOutput.trim(),
        metadata: {
          skill_code: job.skill_code,
          task_id: job.task_id,
          project_id: job.project_id,
          char_count: fullOutput.length,
        },
      }],
    }
  }
}

// ── Helpers ───────────────────────────────────────────────────

function artifactTypeFor(skillCode: string): string {
  const map: Record<string, string> = {
    'wm-proposal':    'proposal_draft',
    'wm-code':        'code_diff',
    'project_admin':  'project_brief',
    'content':        'content_plan',
    'design_deck':    'deck_outline',
    'website':        'website_brief',
    'client_communication': 'client_message_draft',
    'email_draft':    'email_draft',
    'contact_discovery': 'contact_list',
    'finance':        'finance_brief',
    'analysis':       'analysis_report',
    'research':       'research_summary',
    'report':         'executive_report',
    'video_clipping': 'video_edit_plan',
    'generative':     'generative_brief',
  }
  return map[skillCode] ?? map[skillCode.replace('wm-', '')] ?? 'specialist_output'
}

function buildTitle(job: ClaimedJob): string {
  const payload = job.payload ?? {}
  const name = String(payload.task_name ?? payload.taskName ?? job.task_id ?? 'Task')
  const skill = job.skill_code ?? 'specialist'
  return `${skill} — ${name}`
}

interface CommandResult {
  stdout: string
  stderr: string
  exitCode: number
}

function runCommand(
  bin: string,
  args: string[],
  opts: { timeoutMs?: number; cwd?: string } = {},
): Promise<CommandResult> {
  return new Promise((resolve, reject) => {
    // .cmd files on Windows require shell:true to execute
    const needsShell = process.platform === 'win32' && bin.toLowerCase().endsWith('.cmd')
    const proc = spawn(bin, args, {
      cwd: opts.cwd,
      shell: needsShell,
      env: process.env,
    })
    let stdout = ''
    let stderr = ''
    proc.stdout?.on('data', (d: Buffer) => { stdout += d.toString() })
    proc.stderr?.on('data', (d: Buffer) => { stderr += d.toString() })

    const timer = opts.timeoutMs
      ? setTimeout(() => { proc.kill('SIGTERM'); reject(new Error(`Command timed out after ${opts.timeoutMs}ms`)) }, opts.timeoutMs)
      : null

    proc.on('close', (code) => {
      if (timer) clearTimeout(timer)
      resolve({ stdout, stderr, exitCode: code ?? 0 })
    })
    proc.on('error', (err) => {
      if (timer) clearTimeout(timer)
      reject(err)
    })
  })
}

function runClaudeP(
  claudePath: string,
  prompt: string,
  cwd: string,
  onChunk: (chunk: string) => void,
): Promise<{ exitCode: number; stderr: string }> {
  return new Promise((resolve, reject) => {
    // claude -p reads prompt from stdin. .cmd files on Windows require shell:true.
    const needsShell = process.platform === 'win32' && claudePath.toLowerCase().endsWith('.cmd')
    const proc = spawn(claudePath, ['-p', '--output-format', 'text'], {
      cwd,
      shell: needsShell,
      env: process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    })

    // Write prompt to stdin and close
    proc.stdin?.write(prompt, 'utf8')
    proc.stdin?.end()

    let stderr = ''
    proc.stdout?.on('data', (chunk: Buffer) => { onChunk(chunk.toString()) })
    proc.stderr?.on('data', (d: Buffer) => { stderr += d.toString() })

    // 10 minute hard timeout — generous for long specialist drafts
    const timer = setTimeout(() => {
      proc.kill('SIGTERM')
      reject(new Error('claude -p timed out after 10 minutes'))
    }, 600_000)

    proc.on('close', (code) => {
      clearTimeout(timer)
      resolve({ exitCode: code ?? 0, stderr })
    })
    proc.on('error', (err) => {
      clearTimeout(timer)
      reject(err)
    })
  })
}
