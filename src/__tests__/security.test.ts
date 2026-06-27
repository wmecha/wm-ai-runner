import { describe, it, expect } from 'vitest'
import { isPathAllowed, validateWorkspacePath, redactSecrets } from '../security.js'
import { resolve, sep } from 'path'

// ── isPathAllowed ─────────────────────────────────────────────

describe('isPathAllowed', () => {
  const roots = ['/workspace/cognexa', 'C:\\Work\\Cognexa']

  it('allows exact root match', () => {
    expect(isPathAllowed('/workspace/cognexa', roots)).toBe(true)
  })

  it('allows subdirectory of a root', () => {
    expect(isPathAllowed('/workspace/cognexa/project-a', roots)).toBe(true)
  })

  it('rejects path outside all roots', () => {
    expect(isPathAllowed('/tmp/evil', roots)).toBe(false)
    expect(isPathAllowed('/workspace', roots)).toBe(false)
  })

  it('rejects relative paths', () => {
    expect(isPathAllowed('workspace/cognexa', roots)).toBe(false)
    expect(isPathAllowed('./cognexa', roots)).toBe(false)
  })

  it('rejects traversal that resolves outside root', () => {
    // resolve() normalises before comparison — ../.. should not escape
    const traversalAttempt = '/workspace/cognexa/../../../etc/passwd'
    expect(isPathAllowed(traversalAttempt, roots)).toBe(false)
  })

  it('rejects prefix-match trick (directory name extension)', () => {
    // "/workspace/cognexa-evil" must not match root "/workspace/cognexa"
    expect(isPathAllowed('/workspace/cognexa-evil', roots)).toBe(false)
    expect(isPathAllowed('/workspace/cognexaevil', roots)).toBe(false)
  })

  it('returns false when allowed roots list is empty', () => {
    expect(isPathAllowed('/workspace/cognexa', [])).toBe(false)
  })
})

// ── validateWorkspacePath ─────────────────────────────────────

describe('validateWorkspacePath', () => {
  const roots = ['/workspace']

  it('does not throw for a valid absolute path within roots', () => {
    expect(() => validateWorkspacePath('/workspace/project', roots)).not.toThrow()
  })

  it('throws for empty path', () => {
    expect(() => validateWorkspacePath('', roots)).toThrow('required')
  })

  it('throws for relative path', () => {
    expect(() => validateWorkspacePath('workspace/project', roots)).toThrow('absolute')
  })

  it('throws for path outside approved roots', () => {
    expect(() => validateWorkspacePath('/tmp/hack', roots)).toThrow('not in the approved roots')
  })
})

// ── redactSecrets ─────────────────────────────────────────────

describe('redactSecrets', () => {
  it('redacts password= patterns', () => {
    const output = redactSecrets('password=supersecret123')
    expect(output).not.toContain('supersecret123')
    expect(output).toContain('[REDACTED]')
  })

  it('redacts Bearer tokens', () => {
    const output = redactSecrets('Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.abc.def')
    expect(output).not.toContain('eyJhbGciOiJIUzI1NiJ9')
    expect(output).toContain('[REDACTED]')
  })

  it('redacts JWT tokens appearing inline', () => {
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c'
    const output = redactSecrets(`token: ${jwt}`)
    expect(output).not.toContain(jwt)
    expect(output).toContain('[REDACTED]')
  })

  it('redacts OpenAI-style keys', () => {
    const output = redactSecrets('Using sk-abcdefghijklmnopqrstuvwxyz1234567890 for request')
    expect(output).not.toContain('sk-abcdefghijklmnopqrstuvwxyz')
    expect(output).toContain('[REDACTED]')
  })

  it('redacts api_key= pattern', () => {
    const output = redactSecrets('api_key=abc123verysecret')
    expect(output).not.toContain('abc123verysecret')
    expect(output).toContain('[REDACTED]')
  })

  it('does not alter text with no secrets', () => {
    const safe = 'Mock completed job abc-123 for skill=wm-ops'
    expect(redactSecrets(safe)).toBe(safe)
  })

  it('redacts multiple secrets in the same string', () => {
    const input = 'key=secret1 and token=secret2'
    const output = redactSecrets(input)
    expect(output).not.toContain('secret1')
    expect(output).not.toContain('secret2')
  })
})

// ── Symlink escape (conceptual test) ─────────────────────────

describe('symlink escape — path.resolve normalisation', () => {
  it('resolve() collapses .. segments before comparison', () => {
    const base = resolve('/workspace/project')
    const escaped = resolve('/workspace/project/../../etc/passwd')
    // After resolve, the path should no longer be under /workspace/project
    expect(escaped.startsWith(base)).toBe(false)
  })

  it('resolve() does not add trailing separator for comparison safety', () => {
    const root = resolve('/workspace')
    const legitimate = resolve('/workspace/project')
    const trick = resolve('/workspacetrick')
    // Use platform-specific separator so the test works on Windows and POSIX
    expect(legitimate.startsWith(root + sep)).toBe(true)
    expect(trick.startsWith(root + sep)).toBe(false)
  })
})
