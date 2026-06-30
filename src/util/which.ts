import { execFile } from 'child_process'
import { promisify } from 'util'

const execFileAsync = promisify(execFile)

/** Locate a binary in PATH. Returns the resolved path or null. */
export async function which(name: string): Promise<string | null> {
  try {
    const isWin = process.platform === 'win32'
    const cmd = isWin ? 'where' : 'which'
    const { stdout } = await execFileAsync(cmd, [name], { timeout: 3000 })
    const line = stdout.trim().split('\n')[0].trim()
    return line || null
  } catch {
    return null
  }
}
