import { describe, it, expect, vi } from 'vitest'
import { MockAdapter } from '../adapters/mock.js'
import type { ExecutionInput } from '../adapters/types.js'

function makeJob(overrides: Record<string, unknown> = {}): ExecutionInput['job'] {
  return {
    job_id: 'job-test-001',
    task_id: 'TASK-9999',
    project_id: 'proj-001',
    venture_id: 'cognexa',
    source_application: 'task_ops',
    skill_code: 'wm-ops',
    skill_version: '1.0.0',
    executor_policy: {
      primary: 'mock',
      fallbacks: [],
      automaticFallback: false,
      requireApprovalBeforeApiFallback: true,
      maxAttempts: 1,
    },
    attempt_number: 1,
    artifact_destination: null,
    payload: null,
    attempt_id: 'attempt-001',
    lease_expires_at: new Date(Date.now() + 60_000).toISOString(),
    ...overrides,
  }
}

// ── MockAdapter.availability ──────────────────────────────────

describe('MockAdapter.availability', () => {
  it('always reports available=true', async () => {
    const adapter = new MockAdapter()
    const result = await adapter.availability()
    expect(result.available).toBe(true)
  })
})

// ── MockAdapter.execute ───────────────────────────────────────

describe('MockAdapter.execute', () => {
  it('calls onProgress at least once', async () => {
    const adapter = new MockAdapter()
    const progress = vi.fn()
    const input: ExecutionInput = { job: makeJob(), workspaceRoot: '/workspace' }

    await adapter.execute(input, progress)

    expect(progress).toHaveBeenCalled()
  })

  it('calls onProgress with 0% and 100% markers', async () => {
    const adapter = new MockAdapter()
    const calls: [string, number | undefined][] = []
    const input: ExecutionInput = { job: makeJob(), workspaceRoot: '/workspace' }

    await adapter.execute(input, (msg, pct) => calls.push([msg, pct]))

    const percentages = calls.map(([, pct]) => pct).filter((p) => p !== undefined)
    expect(percentages).toContain(0)
    expect(percentages).toContain(100)
  })

  it('returns exitCode 0', async () => {
    const adapter = new MockAdapter()
    const input: ExecutionInput = { job: makeJob(), workspaceRoot: '/workspace' }
    const result = await adapter.execute(input, vi.fn())
    expect(result.exitCode).toBe(0)
  })

  it('returns at least one artifact', async () => {
    const adapter = new MockAdapter()
    const input: ExecutionInput = { job: makeJob(), workspaceRoot: '/workspace' }
    const result = await adapter.execute(input, vi.fn())
    expect(result.artifacts.length).toBeGreaterThan(0)
  })

  it('artifact content contains the job_id', async () => {
    const adapter = new MockAdapter()
    const input: ExecutionInput = { job: makeJob(), workspaceRoot: '/workspace' }
    const result = await adapter.execute(input, vi.fn())
    const content = result.artifacts[0].content ?? ''
    expect(content).toContain('job-test-001')
  })

  it('artifact content is valid JSON', async () => {
    const adapter = new MockAdapter()
    const input: ExecutionInput = { job: makeJob(), workspaceRoot: '/workspace' }
    const result = await adapter.execute(input, vi.fn())
    expect(() => JSON.parse(result.artifacts[0].content ?? '')).not.toThrow()
  })

  it('logsSummary does not contain secrets', async () => {
    const adapter = new MockAdapter()
    // Job payload with a simulated key value — mock adapter should not echo it
    const input: ExecutionInput = {
      job: makeJob({ payload: { api_key: 'sk-supersecret' } }),
      workspaceRoot: '/workspace',
    }
    const result = await adapter.execute(input, vi.fn())
    // The mock adapter doesn't touch payload, so logs_summary should not leak it
    expect(result.logsSummary ?? '').not.toContain('sk-supersecret')
  })

  it('handles null task_id gracefully', async () => {
    const adapter = new MockAdapter()
    const input: ExecutionInput = { job: makeJob({ task_id: null }), workspaceRoot: '/workspace' }
    await expect(adapter.execute(input, vi.fn())).resolves.toBeDefined()
  })
})

// ── Adapter code constant ─────────────────────────────────────

describe('MockAdapter.code', () => {
  it('reports code as "mock"', () => {
    const adapter = new MockAdapter()
    expect(adapter.code).toBe('mock')
  })
})
