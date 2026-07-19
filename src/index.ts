import { loadConfig } from './config.js'
import { Runner } from './runner.js'
import { MockAdapter } from './adapters/mock.js'
import { ClaudeCodeAdapter } from './adapters/claude-code.js'
import { CodexAdapter } from './adapters/codex.js'
import type { ExecutorAdapter } from './adapters/types.js'

async function main(): Promise<void> {
  const config = loadConfig()

  const adapterRegistry: Record<string, ExecutorAdapter> = {
    mock: new MockAdapter(),
    local_claude_code: new ClaudeCodeAdapter(),
    local_codex: new CodexAdapter(),                // M-003C
    // api_openrouter: new OpenRouterAdapter(),     // M-003E — hosted; requires explicit approval policy
    // api_openai: new OpenAIAdapter(),             // M-003E — hosted; requires explicit approval policy
  }

  const adapters = config.executorTypes
    .map((t) => adapterRegistry[t])
    .filter(Boolean) as ExecutorAdapter[]

  if (adapters.length === 0) {
    console.error(
      `No adapters registered for configured executor types: ${config.executorTypes.join(', ')}. ` +
      `Available: ${Object.keys(adapterRegistry).join(', ')}`
    )
    process.exit(1)
  }

  const runner = new Runner(config, adapters)

  process.on('SIGINT', () => {
    console.log('\nShutting down runner...')
    runner.stop()
    process.exit(0)
  })

  process.on('SIGTERM', () => {
    runner.stop()
    process.exit(0)
  })

  await runner.start()
}

main().catch((err) => {
  console.error('Runner fatal error:', err)
  process.exit(1)
})
