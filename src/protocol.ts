// Typed HTTP client for the Task Ops runner protocol.
// All requests include the device auth headers.
// No direct Supabase access — the runner only talks to the Task Ops API.

export interface ClaimedJob {
  job_id: string
  task_id: string | null
  project_id: string | null
  venture_id: string | null
  source_application: string | null
  skill_code: string | null
  skill_version: string
  executor_policy: Record<string, unknown>
  attempt_number: number
  artifact_destination: Record<string, unknown> | null
  payload: Record<string, unknown> | null
  attempt_id: string
  lease_expires_at: string
}

export class RunnerProtocol {
  private baseUrl: string
  private deviceId: string
  private deviceSecret: string

  constructor(baseUrl: string, deviceId: string, deviceSecret: string) {
    this.baseUrl = baseUrl
    this.deviceId = deviceId
    this.deviceSecret = deviceSecret
  }

  private headers(): Record<string, string> {
    return {
      'Content-Type': 'application/json',
      'X-Runner-Device-Id': this.deviceId,
      'X-Runner-Device-Key': this.deviceSecret,
    }
  }

  async heartbeat(payload?: { runtime_status?: Record<string, Record<string, string>> }): Promise<{ ok: boolean; paused?: boolean }> {
    const res = await fetch(`${this.baseUrl}/api/runner/heartbeat`, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify(payload ?? {}),
    })
    return res.json()
  }

  async pollForJob(executorType: string, workspaceRoot: string): Promise<
    { available: false } | { available: true; job: ClaimedJob }
  > {
    const params = new URLSearchParams({
      executor_type: executorType,
      workspace_root: workspaceRoot,
    })
    const res = await fetch(`${this.baseUrl}/api/runner/jobs?${params}`, {
      headers: this.headers(),
    })
    if (!res.ok && res.status !== 404) {
      throw new Error(`Poll failed: ${res.status} ${await res.text()}`)
    }
    return res.json()
  }

  async renewLease(jobId: string, leaseDurationSeconds = 120): Promise<{ ok: boolean; lease_expires_at: string }> {
    const res = await fetch(`${this.baseUrl}/api/runner/jobs/${jobId}/lease/renew`, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify({ lease_duration_seconds: leaseDurationSeconds }),
    })
    return res.json()
  }

  async submitProgress(jobId: string, message: string, percentComplete?: number): Promise<void> {
    await fetch(`${this.baseUrl}/api/runner/jobs/${jobId}/progress`, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify({ message, percent_complete: percentComplete }),
    })
  }

  async saveCheckpoint(jobId: string, summary: string, data: Record<string, unknown>): Promise<{ checkpoint_id: string }> {
    const res = await fetch(`${this.baseUrl}/api/runner/jobs/${jobId}/checkpoint`, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify({ summary, data }),
    })
    return res.json()
  }

  async submitArtifact(
    jobId: string,
    attemptId: string,
    artifact: { artifact_type: string; title: string; content?: string; url?: string; metadata?: Record<string, unknown> }
  ): Promise<{ artifact_id: string }> {
    const res = await fetch(`${this.baseUrl}/api/runner/jobs/${jobId}/artifacts`, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify({ ...artifact, attempt_id: attemptId }),
    })
    if (!res.ok) throw new Error(`Artifact submit failed: ${res.status} ${await res.text()}`)
    return res.json()
  }

  async completeJob(
    jobId: string,
    attemptId: string,
    exitCode: number,
    opts?: { logs_summary?: string; git_branch?: string; git_commit?: string }
  ): Promise<void> {
    const res = await fetch(`${this.baseUrl}/api/runner/jobs/${jobId}/complete`, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify({ attempt_id: attemptId, exit_code: exitCode, ...opts }),
    })
    if (!res.ok) throw new Error(`Complete failed: ${res.status} ${await res.text()}`)
  }

  async failJob(
    jobId: string,
    attemptId: string,
    errorSummary: string,
    opts?: { logs_summary?: string; exit_code?: number }
  ): Promise<void> {
    await fetch(`${this.baseUrl}/api/runner/jobs/${jobId}/fail`, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify({ attempt_id: attemptId, error_summary: errorSummary, ...opts }),
    })
  }

  async requestFallback(
    jobId: string,
    attemptId: string,
    reason: string,
    context?: {
      completed_work?: string
      commands_run?: string[]
      files_changed?: string[]
      remaining_work?: string
      resume_instructions?: string
    }
  ): Promise<{ handoff_id: string }> {
    const res = await fetch(`${this.baseUrl}/api/runner/jobs/${jobId}/fallback`, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify({ attempt_id: attemptId, reason, ...context }),
    })
    if (!res.ok) throw new Error(`Fallback failed: ${res.status} ${await res.text()}`)
    return res.json()
  }

  async releaseJob(jobId: string, attemptId: string): Promise<void> {
    await fetch(`${this.baseUrl}/api/runner/jobs/${jobId}/release`, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify({ attempt_id: attemptId }),
    })
  }
}
