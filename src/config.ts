import { readFileSync, existsSync } from 'fs'
import { resolve } from 'path'

export interface RunnerConfig {
  taskOpsBaseUrl: string
  deviceId: string
  deviceSecret: string
  executorTypes: string[]
  workspaceRoots: string[]
  pollIntervalMs: number
  leaseRenewIntervalMs: number
  runnerVersion: string
  logLevel: 'debug' | 'info' | 'warn' | 'error'
}

export function loadConfig(): RunnerConfig {
  // Load .env.local if present (dev), otherwise rely on process.env
  const envPath = resolve(process.cwd(), '.env.local')
  if (existsSync(envPath)) {
    const lines = readFileSync(envPath, 'utf-8').split('\n')
    for (const line of lines) {
      const trimmed = line.trim()
      if (!trimmed || trimmed.startsWith('#')) continue
      const eq = trimmed.indexOf('=')
      if (eq < 0) continue
      const key = trimmed.slice(0, eq).trim()
      const val = trimmed.slice(eq + 1).trim().replace(/^["']|["']$/g, '')
      if (!process.env[key]) process.env[key] = val
    }
  }

  const required = (key: string): string => {
    const val = process.env[key]
    if (!val) throw new Error(`Required env var ${key} is not set. See wm-ai-runner/.env.local.example`)
    return val
  }

  const workspaceRoots = (process.env.RUNNER_WORKSPACE_ROOTS ?? '')
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean)

  const executorTypes = (process.env.RUNNER_EXECUTOR_TYPES ?? 'mock')
    .split(',')
    .map((t) => t.trim())
    .filter(Boolean)

  return {
    taskOpsBaseUrl: required('TASK_OPS_BASE_URL').replace(/\/$/, ''),
    deviceId: required('RUNNER_DEVICE_ID'),
    deviceSecret: required('RUNNER_DEVICE_SECRET'),
    executorTypes,
    workspaceRoots,
    pollIntervalMs: parseInt(process.env.RUNNER_POLL_INTERVAL_MS ?? '10000', 10),
    leaseRenewIntervalMs: parseInt(process.env.RUNNER_LEASE_RENEW_INTERVAL_MS ?? '60000', 10),
    runnerVersion: '0.1.0',
    logLevel: (process.env.LOG_LEVEL as RunnerConfig['logLevel']) ?? 'info',
  }
}
