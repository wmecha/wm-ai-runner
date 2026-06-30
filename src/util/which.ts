import { execFile } from 'child_process'
import { promisify } from 'util'

const execFileAsync = promisify(execFile)

/** Locate a binary in PATH. Returns the resolved path or null. */
export async function which(name: string): Promise<string | null> {
  try {
    const isWin = process.platform === 'win32'
    const cmd = isWin ? 'where' : 'which'
    const { stdout } = await execFileAsync(cmd, [name], { timeout: 3000 })
    const lines = stdout.trim().split('\n').map((l) => l.trim()).filter(Boolean)
    if (lines.length === 0) return null

    // On Windows, prefer the .cmd wrapper — it's what the shell resolves to
    if (isWin) {
      const cmdLine = lines.find((l) => l.toLowerCase().endsWith('.cmd'))
      return cmdLine ?? lines[0]
    }
    return lines[0]
  } catch {
    return null
  }
}
