// CodexAdapter pure-function tests — M-003C.
// The subprocess itself is exercised by the live production proof; these
// cover event parsing, failure classification, envelope handling, argument
// construction and prompt bounding.

import { describe, it, expect } from 'vitest'
import {
  classifyCodexFailure,
  ingestCodexEventLine,
  newCodexRunEvents,
  parseCodexEnvelope,
  buildCodexArgs,
  buildCodexPrompt,
} from '../adapters/codex.js'
import type { ClaimedJob } from '../protocol.js'

function job(payload: Record<string, unknown> = {}): ClaimedJob {
  return {
    job_id: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
    task_id: 'TASK-0150',
    project_id: 'PROJ-044',
    venture_id: null,
    source_application: 'task_ops',
    skill_code: 'wm-code',
    skill_version: '1.0.0',
    executor_policy: {},
    attempt_number: 0,
    artifact_destination: null,
    payload,
    attempt_id: 'attempt-1',
    lease_expires_at: new Date(Date.now() + 600_000).toISOString(),
  }
}

describe('classifyCodexFailure', () => {
  it('classifies authentication failures as non-retriable', () => {
    const c = classifyCodexFailure(1, 'Error: Not logged in. Run codex login.', [])
    expect(c.state).toBe('authentication_required')
    expect(c.retriable).toBe(false)
  })

  it('classifies quota exhaustion distinctly from rate limits', () => {
    expect(classifyCodexFailure(1, '', ['You have hit your usage limit for the week']).state).toBe('quota_exhausted')
    expect(classifyCodexFailure(1, 'HTTP 429 Too Many Requests — please try again later', []).state).toBe('rate_limited')
  })

  it('classifies network failures as retriable offline', () => {
    const c = classifyCodexFailure(1, 'fetch failed: getaddrinfo ENOTFOUND api.openai.com', [])
    expect(c.state).toBe('offline')
    expect(c.retriable).toBe(true)
  })

  it('classifies CLI/model version mismatch as degraded (the 0.130.0 incident)', () => {
    const c = classifyCodexFailure(1, '', [
      '{"type":"error","status":400,"error":{"message":"The model requires a newer version of Codex. Please upgrade to the latest app or CLI and try again."}}',
    ])
    expect(c.state).toBe('degraded')
    expect(c.retriable).toBe(false)
  })

  it('never infers quota exhaustion from a generic failure', () => {
    const c = classifyCodexFailure(1, 'something exploded', [])
    expect(c.state).toBe('unknown')
  })
})

describe('ingestCodexEventLine', () => {
  it('captures thread id, agent messages, usage and turn state', () => {
    const ev = newCodexRunEvents()
    ingestCodexEventLine(ev, '{"type":"thread.started","thread_id":"019f78fa-55d3-7911-85cf-e6f2318fc090"}')
    ingestCodexEventLine(ev, '{"type":"turn.started"}')
    ingestCodexEventLine(ev, '{"type":"item.completed","item":{"id":"item_0","type":"agent_message","text":"PROBE_OK"}}')
    ingestCodexEventLine(ev, '{"type":"turn.completed","usage":{"input_tokens":17244,"output_tokens":7}}')
    expect(ev.threadId).toBe('019f78fa-55d3-7911-85cf-e6f2318fc090')
    expect(ev.agentMessages).toEqual(['PROBE_OK'])
    expect(ev.turnCompleted).toBe(true)
    expect(ev.turnFailed).toBe(false)
    expect(ev.usage).toMatchObject({ input_tokens: 17244 })
  })

  it('records turn.failed and error events for classification', () => {
    const ev = newCodexRunEvents()
    ingestCodexEventLine(ev, '{"type":"error","message":"boom"}')
    ingestCodexEventLine(ev, '{"type":"turn.failed","error":{"message":"boom"}}')
    expect(ev.turnFailed).toBe(true)
    expect(ev.errorEvents.length).toBe(2)
  })

  it('ignores non-JSON lines (CLI log noise)', () => {
    const ev = newCodexRunEvents()
    expect(ingestCodexEventLine(ev, '2026-07-19T05:56:02Z ERROR codex_core::session: skill yaml')).toBeNull()
    expect(ev.errorEvents).toEqual([])
  })
})

describe('parseCodexEnvelope', () => {
  it('parses a structured envelope', () => {
    const { envelope, structured } = parseCodexEnvelope(JSON.stringify({
      message: 'Implemented the helper',
      questions: ['Should I also update the README?'],
      blockers: [],
      artifacts: [{ title: 'diff', artifact_type: 'code_diff', content: '--- a/x' }],
      checkpoint: { stage: 'implementation', status: 'completed' },
      requires_human_approval: false,
    }))
    expect(structured).toBe(true)
    expect(envelope.message).toBe('Implemented the helper')
    expect(envelope.questions).toHaveLength(1)
    expect(envelope.artifacts[0].artifact_type).toBe('code_diff')
  })

  it('tolerates markdown fences around the JSON', () => {
    const { structured, envelope } = parseCodexEnvelope('```json\n{"message":"hi","checkpoint":{"stage":"conversation","status":"completed"}}\n```')
    expect(structured).toBe(true)
    expect(envelope.message).toBe('hi')
  })

  it('wraps unstructured output without inventing fields', () => {
    const { structured, envelope } = parseCodexEnvelope('Just plain prose output.')
    expect(structured).toBe(false)
    expect(envelope.message).toBe('Just plain prose output.')
    expect(envelope.requires_human_approval).toBe(false)
    expect(envelope.artifacts).toEqual([])
  })
})

describe('buildCodexArgs', () => {
  it('places global flags before the resume subcommand (CLI 0.144 parsing)', () => {
    const args = buildCodexArgs({ cwd: 'C:/work', sandbox: 'read-only', resumeThreadId: 'thread-1' })
    const resumeIdx = args.indexOf('resume')
    expect(resumeIdx).toBeGreaterThan(-1)
    expect(args.indexOf('--json')).toBeLessThan(resumeIdx)
    expect(args.indexOf('-s')).toBeLessThan(resumeIdx)
    expect(args[resumeIdx + 1]).toBe('thread-1')
  })

  it('omits resume for fresh sessions', () => {
    const args = buildCodexArgs({ cwd: 'C:/work', sandbox: 'workspace-write', resumeThreadId: null })
    expect(args).not.toContain('resume')
    expect(args).toContain('workspace-write')
  })
})

describe('buildCodexPrompt', () => {
  it('prefers the explicit bounded context package', () => {
    const p = buildCodexPrompt(job({ prompt: 'BOUNDED CONTEXT PACKAGE v1' }))
    expect(p).toContain('BOUNDED CONTEXT PACKAGE v1')
    expect(p).toContain('RESPONSE CONTRACT')
  })

  it('composes a governed fallback prompt from task fields', () => {
    const p = buildCodexPrompt(job({ task_name: 'Fix the flaky test', task_description: 'vitest timing issue' }))
    expect(p).toContain('Fix the flaky test')
    expect(p).toContain('never mark the parent task complete')
    expect(p).toContain('RESPONSE CONTRACT')
  })
})
