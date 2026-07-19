import { RunnerProtocol, type ClaimedJob } from './protocol.js'
import type { ExecutorAdapter } from './adapters/types.js'
import { validateWorkspacePath, redactSecrets } from './security.js'
import type { RunnerConfig } from './config.js'

export class Runner {
  private protocol: RunnerProtocol
  private adapters: Map<string, ExecutorAdapter>
  private config: RunnerConfig
  private stopping = false
  private activeLeaseTimers: Map<string, ReturnType<typeof setInterval>> = new Map()

  constructor(config: RunnerConfig, adapters: ExecutorAdapter[]) {
    this.config = config
    this.protocol = new RunnerProtocol(config.taskOpsBaseUrl, config.deviceId, config.deviceSecret)
    this.adapters = new Map(adapters.map((a) => [a.code, a]))
  }

  async start(): Promise<void> {
    log('info', `Runner started — device ${this.config.deviceId}`)
    log('info', `Executor types: ${this.config.executorTypes.join(', ')}`)
    log('info', `Workspace roots: ${this.config.workspaceRoots.join(', ')}`)

    while (!this.stopping) {
      try {
        await this.protocol.heartbeat({ runtime_status: await this.runtimeStatus() })
        await this.pollCycle()
      } catch (err) {
        log('warn', `Poll cycle error: ${String(err)}`)
      }
      await sleep(this.config.pollIntervalMs)
    }

    log('info', 'Runner stopped.')
  }

  private runtimeStatusCache: { at: number; value: Record<string, Record<string, string>> } | null = null

  /** Non-secret per-executor auth/availability registry for heartbeats. */
  private async runtimeStatus(): Promise<Record<string, Record<string, string>>> {
    const TTL = 60_000
    if (this.runtimeStatusCache && Date.now() - this.runtimeStatusCache.at < TTL) {
      return this.runtimeStatusCache.value
    }
    const value: Record<string, Record<string, string>> = {}
    for (const [code, adapter] of this.adapters) {
      try {
        const avail = await adapter.availability()
        const reason = (avail.reason ?? '').toLowerCase()
        const state = avail.available
          ? 'available'
          : /auth/.test(reason) ? 'authentication_required'
          : /quota|usage limit/.test(reason) ? 'quota_exhausted'
          : /rate/.test(reason) ? 'rate_limited'
          : /not found|install/.test(reason) ? 'offline'
          : 'degraded'
        value[code] = {
          state,
          quota_state: state === 'quota_exhausted' ? 'exhausted' : state === 'available' ? 'available' : 'unknown',
          account_alias: process.env[`RUNNER_${code.toUpperCase()}_ACCOUNT_ALIAS`] ?? 'default',
          last_auth_check: new Date().toISOString(),
          ...(adapter.describeRuntime?.() ?? {}),
        }
      } catch (err) {
        value[code] = { state: 'unknown', reason: String(err).slice(0, 200) }
      }
    }
    this.runtimeStatusCache = { at: Date.now(), value }
    return value
  }

  stop(): void {
    this.stopping = true
    for (const timer of this.activeLeaseTimers.values()) clearInterval(timer)
  }

  private async pollCycle(): Promise<void> {
    for (const executorType of this.config.executorTypes) {
      const adapter = this.adapters.get(executorType)
      if (!adapter) {
        log('debug', `No adapter registered for executor type: ${executorType}`)
        continue
      }

      const { available: adapterAvailable } = await adapter.availability()
      if (!adapterAvailable) {
        log('debug', `Adapter ${executorType} is not available`)
        continue
      }

      const workspaceRoot = this.config.workspaceRoots[0]
      if (!workspaceRoot) {
        log('warn', 'No workspace root configured — skipping poll')
        continue
      }

      const result = await this.protocol.pollForJob(executorType, workspaceRoot)
      if (!result.available) continue

      log('info', `Claimed job ${result.job.job_id} (attempt ${result.job.attempt_number}) for ${executorType}`)
      await this.executeJob(result.job, adapter, workspaceRoot)
      break // process one job per cycle
    }
  }

  private async executeJob(
    job: ClaimedJob,
    adapter: ExecutorAdapter,
    workspaceRoot: string
  ): Promise<void> {
    const { job_id, attempt_id } = job

    try {
      validateWorkspacePath(workspaceRoot, this.config.workspaceRoots)
    } catch (err) {
      await this.protocol.failJob(job_id, attempt_id, `Workspace validation failed: ${String(err)}`)
      return
    }

    // Start lease renewal timer
    const renewTimer = setInterval(async () => {
      try {
        await this.protocol.renewLease(job_id)
      } catch (err) {
        log('warn', `Lease renewal failed for ${job_id}: ${String(err)}`)
      }
    }, this.config.leaseRenewIntervalMs)
    this.activeLeaseTimers.set(job_id, renewTimer)

    try {
      const result = await adapter.execute(
        { job, workspaceRoot },
        async (msg, pct) => {
          log('info', `[${job_id}] ${msg}${pct !== undefined ? ` (${pct}%)` : ''}`)
          await this.protocol.submitProgress(job_id, msg, pct)
        }
      )

      // Submit artifacts (idempotent)
      for (const artifact of result.artifacts) {
        try {
          await this.protocol.submitArtifact(job_id, attempt_id, artifact)
          log('info', `[${job_id}] Artifact submitted: ${artifact.title}`)
        } catch (err) {
          log('warn', `[${job_id}] Artifact submit failed: ${String(err)}`)
        }
      }

      if (result.exitCode !== 0) {
        // A non-zero exit is a FAILED attempt: report it as such so Task Ops
        // can retry or fall back per the executor policy — never record a
        // failure as a completed job.
        await this.protocol.failJob(job_id, attempt_id, redactSecrets(result.logsSummary ?? `exit ${result.exitCode}`), {
          logs_summary: redactSecrets(result.logsSummary ?? ''),
          exit_code: result.exitCode,
        })
        log('warn', `[${job_id}] Attempt failed (exit ${result.exitCode}) — reported for retry/fallback`)
        return
      }

      await this.protocol.completeJob(job_id, attempt_id, result.exitCode, {
        logs_summary: redactSecrets(result.logsSummary ?? ''),
        git_branch: result.gitBranch,
        git_commit: result.gitCommit,
      })

      log('info', `[${job_id}] Completed with exit code ${result.exitCode}`)
    } catch (err) {
      const errStr = redactSecrets(String(err))
      log('error', `[${job_id}] Execution failed: ${errStr}`)
      await this.protocol.failJob(job_id, attempt_id, errStr, { exit_code: 1 })
    } finally {
      clearInterval(renewTimer)
      this.activeLeaseTimers.delete(job_id)
    }
  }
}

function log(level: string, msg: string): void {
  const ts = new Date().toISOString()
  console.log(`[${ts}] [${level.toUpperCase()}] ${msg}`)
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
