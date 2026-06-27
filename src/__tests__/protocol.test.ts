import { describe, it, expect, vi, beforeEach } from 'vitest'
import { RunnerProtocol } from '../protocol.js'

// Mock global fetch
const mockFetch = vi.fn()
vi.stubGlobal('fetch', mockFetch)

function makeResponse(body: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  }
}

describe('RunnerProtocol', () => {
  let proto: RunnerProtocol

  beforeEach(() => {
    mockFetch.mockReset()
    proto = new RunnerProtocol('https://tasks.example.com', 'device-uuid-001', 'secret-hex-abc')
  })

  it('heartbeat sends correct auth headers', async () => {
    mockFetch.mockResolvedValueOnce(makeResponse({ ok: true }))
    await proto.heartbeat()

    const [url, opts] = mockFetch.mock.calls[0]
    expect(url).toContain('/api/runner/heartbeat')
    expect((opts as RequestInit).method).toBe('POST')
    const headers = (opts as RequestInit).headers as Record<string, string>
    expect(headers['X-Runner-Device-Id']).toBe('device-uuid-001')
    expect(headers['X-Runner-Device-Key']).toBe('secret-hex-abc')
  })

  it('pollForJob returns available:false when 404', async () => {
    mockFetch.mockResolvedValueOnce(makeResponse({ available: false }, 200))
    const result = await proto.pollForJob('mock', '/workspace')
    expect(result.available).toBe(false)
  })

  it('pollForJob returns available:true with job when job is present', async () => {
    const fakeJob = {
      job_id: 'job-001',
      task_id: null,
      project_id: null,
      venture_id: null,
      source_application: 'task_ops',
      skill_code: 'wm-ops',
      skill_version: '1.0.0',
      executor_policy: { primary: 'mock' },
      attempt_number: 1,
      artifact_destination: null,
      payload: null,
      attempt_id: 'attempt-001',
      lease_expires_at: new Date(Date.now() + 60000).toISOString(),
    }
    mockFetch.mockResolvedValueOnce(makeResponse({ available: true, job: fakeJob }))
    const result = await proto.pollForJob('mock', '/workspace')
    expect(result.available).toBe(true)
    if (result.available) {
      expect(result.job.job_id).toBe('job-001')
    }
  })

  it('pollForJob throws on non-404 error', async () => {
    mockFetch.mockResolvedValueOnce(makeResponse({ error: 'server error' }, 500))
    await expect(proto.pollForJob('mock', '/workspace')).rejects.toThrow('Poll failed: 500')
  })

  it('renewLease sends POST to correct URL', async () => {
    mockFetch.mockResolvedValueOnce(makeResponse({ ok: true, lease_expires_at: new Date().toISOString() }))
    await proto.renewLease('job-001')

    const [url] = mockFetch.mock.calls[0]
    expect(url).toContain('/api/runner/jobs/job-001/lease/renew')
  })

  it('submitProgress sends POST with message and percent', async () => {
    mockFetch.mockResolvedValueOnce(makeResponse({ ok: true }))
    await proto.submitProgress('job-001', 'Step 1 done', 50)

    const [url, opts] = mockFetch.mock.calls[0]
    expect(url).toContain('/api/runner/jobs/job-001/progress')
    const body = JSON.parse((opts as RequestInit).body as string)
    expect(body.message).toBe('Step 1 done')
    expect(body.percent_complete).toBe(50)
  })

  it('submitArtifact sends POST with artifact body', async () => {
    mockFetch.mockResolvedValueOnce(makeResponse({ artifact_id: 'art-001' }))
    const result = await proto.submitArtifact('job-001', 'attempt-001', {
      artifact_type: 'mock_output',
      title: 'Test artifact',
      content: '{"result":"ok"}',
    })

    const [url, opts] = mockFetch.mock.calls[0]
    expect(url).toContain('/api/runner/jobs/job-001/artifacts')
    const body = JSON.parse((opts as RequestInit).body as string)
    expect(body.artifact_type).toBe('mock_output')
    expect(body.attempt_id).toBe('attempt-001')
    expect(result.artifact_id).toBe('art-001')
  })

  it('completeJob sends POST with exit_code and attempt_id', async () => {
    mockFetch.mockResolvedValueOnce(makeResponse({ ok: true }))
    await proto.completeJob('job-001', 'attempt-001', 0, { logs_summary: 'done' })

    const [url, opts] = mockFetch.mock.calls[0]
    expect(url).toContain('/api/runner/jobs/job-001/complete')
    const body = JSON.parse((opts as RequestInit).body as string)
    expect(body.exit_code).toBe(0)
    expect(body.attempt_id).toBe('attempt-001')
  })

  it('failJob sends POST to fail endpoint', async () => {
    mockFetch.mockResolvedValueOnce(makeResponse({ ok: true }))
    await proto.failJob('job-001', 'attempt-001', 'execution crashed', { exit_code: 1 })

    const [url, opts] = mockFetch.mock.calls[0]
    expect(url).toContain('/api/runner/jobs/job-001/fail')
    const body = JSON.parse((opts as RequestInit).body as string)
    expect(body.error_summary).toBe('execution crashed')
  })

  it('saveCheckpoint sends summary and data', async () => {
    mockFetch.mockResolvedValueOnce(makeResponse({ checkpoint_id: 'ckpt-001' }))
    const result = await proto.saveCheckpoint('job-001', 'halfway done', { step: 2 })

    const [url, opts] = mockFetch.mock.calls[0]
    expect(url).toContain('/api/runner/jobs/job-001/checkpoint')
    const body = JSON.parse((opts as RequestInit).body as string)
    expect(body.summary).toBe('halfway done')
    expect(body.data).toEqual({ step: 2 })
    expect(result.checkpoint_id).toBe('ckpt-001')
  })
})
