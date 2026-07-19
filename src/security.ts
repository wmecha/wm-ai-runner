import { resolve, isAbsolute } from 'path'

// Path allowlist enforcement — prevents jobs from specifying arbitrary paths.

export function isPathAllowed(targetPath: string, allowedRoots: string[]): boolean {
  if (!isAbsolute(targetPath)) return false
  if (allowedRoots.length === 0) return false
  const normalised = resolve(targetPath)
  return allowedRoots.some((root) => {
    const normRoot = resolve(root)
    return normalised === normRoot || normalised.startsWith(normRoot + '/')
      || normalised.startsWith(normRoot + '\\')
  })
}

// Redact common secret patterns from log output before submission.
const SECRET_PATTERNS: RegExp[] = [
  /(?:password|secret|token|key|api_key|apikey)[\s=:]+["']?([^\s"']+)["']?/gi,
  /Bearer\s+[A-Za-z0-9\-._~+/]+=*/g,
  /eyJ[A-Za-z0-9\-_]+\.[A-Za-z0-9\-_]+\.[A-Za-z0-9\-_]*/g,  // JWTs
  /sk-[A-Za-z0-9]{20,}/g,   // OpenAI-style keys
  /tos_live_[A-Za-z0-9]{8,}/g,  // Task Ops agent/service tokens
]

export function redactSecrets(text: string): string {
  let result = text
  for (const pattern of SECRET_PATTERNS) {
    result = result.replace(pattern, '[REDACTED]')
  }
  return result
}

// Validate that a workspace path string is safe (no traversal).
export function validateWorkspacePath(path: string, allowedRoots: string[]): void {
  if (!path) throw new Error('Workspace path is required')
  if (!isAbsolute(path)) throw new Error(`Workspace path must be absolute: ${path}`)
  if (!isPathAllowed(path, allowedRoots)) {
    throw new Error(`Workspace path "${path}" is not in the approved roots list`)
  }
}
