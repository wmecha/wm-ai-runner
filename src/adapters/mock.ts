import type { ExecutorAdapter, ExecutionInput, ExecutionResult } from './types.js'

// Mock adapter — used for end-to-end queue/lease/handoff testing.
// Does not invoke any real AI tool. Safe to run in CI or on any device.
export class MockAdapter implements ExecutorAdapter {
  readonly code = 'mock'

  async availability(): Promise<{ available: boolean; reason?: string }> {
    return { available: true }
  }

  async execute(
    input: ExecutionInput,
    onProgress: (msg: string, pct?: number) => void
  ): Promise<ExecutionResult> {
    const { job } = input

    onProgress('Mock executor: starting', 0)
    await sleep(500)

    onProgress('Mock executor: reading context', 25)
    await sleep(500)

    onProgress('Mock executor: generating output', 50)
    await sleep(500)

    onProgress('Mock executor: writing artifact', 75)
    await sleep(200)

    onProgress('Mock executor: complete', 100)

    return {
      exitCode: 0,
      logsSummary: `Mock completed job ${job.job_id} (attempt ${job.attempt_number}) for skill=${job.skill_code ?? 'none'}`,
      artifacts: [
        {
          artifact_type: 'mock_output',
          title: `Mock output for ${job.task_id ?? job.job_id}`,
          content: JSON.stringify({
            mock: true,
            job_id: job.job_id,
            task_id: job.task_id,
            skill_code: job.skill_code,
            attempt_number: job.attempt_number,
            timestamp: new Date().toISOString(),
          }, null, 2),
          metadata: { mock: true },
        },
      ],
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
