import type { ClaimedJob } from '../protocol.js'

export interface ExecutionInput {
  job: ClaimedJob
  workspaceRoot: string
}

export interface ExecutionResult {
  exitCode: number
  logsSummary?: string
  gitBranch?: string
  gitCommit?: string
  artifacts: {
    artifact_type: string
    title: string
    content?: string
    url?: string
    metadata?: Record<string, unknown>
  }[]
}

export interface ExecutorAdapter {
  readonly code: string

  availability(): Promise<{ available: boolean; reason?: string }>
  execute(input: ExecutionInput, onProgress: (msg: string, pct?: number) => void): Promise<ExecutionResult>
  /**
   * Non-secret runtime descriptor for the heartbeat auth registry
   * (authentication_mode, billing_mode, model, cli_version, account_alias).
   * Must never include tokens, passwords, cookies, or credential payloads.
   */
  describeRuntime?(): Record<string, string>
}
