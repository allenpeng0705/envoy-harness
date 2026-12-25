import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const WORKER = fileURLToPath(new URL('./print-worker.mjs', import.meta.url))

/**
 * Run one native Oasis SDK capture in a child process. The child supplies
 * Node's vm-modules flag, so the DSH Host does not need to be restarted with
 * experimental flags.
 */
export async function runPrint({ request, cwd, config, signal }) {
  const child = spawn(process.execPath, ['--experimental-vm-modules', '--disable-warning=ExperimentalWarning', WORKER], {
    cwd,
    env: { ...process.env, NODE_NO_WARNINGS: '1' },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  let stdout = ''
  let stderr = ''
  let settled = false
  let timer
  let onAbort
  try {
    const result = await new Promise((resolve, reject) => {
      const finish = (fn, value) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        fn(value)
      }
      onAbort = () => {
        try { child.kill('SIGTERM') } catch {}
        finish(reject, new Error('Oasis print was aborted'))
      }
      if (signal?.aborted) {
        onAbort()
        return
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      timer = setTimeout(() => {
        try { child.kill('SIGTERM') } catch {}
        finish(reject, new Error(`Oasis print timed out after ${config.printTimeoutMs}ms`))
      }, config.printTimeoutMs)
      child.stdout.on('data', chunk => { stdout += chunk.toString() })
      child.stderr.on('data', chunk => { stderr = (stderr + chunk.toString()).slice(-12000) })
      child.on('error', error => finish(reject, error))
      child.on('exit', (code, exitSignal) => {
        if (!stdout.trim()) {
          finish(reject, new Error(`Oasis print exited without a result (code ${code}, signal ${exitSignal}). ${stderr.slice(-2000)}`))
          return
        }
        try {
          finish(resolve, JSON.parse(stdout))
        } catch {
          finish(reject, new Error(`Oasis print returned invalid JSON. ${stderr.slice(-2000)}`))
        }
      })
      try {
        child.stdin.end(JSON.stringify(request))
      } catch (error) {
        finish(reject, error)
      }
    })
    if (!result.ok) throw new Error(result.error ?? 'Oasis print failed')
    return result
  } finally {
    clearTimeout(timer)
    if (signal) signal.removeEventListener('abort', onAbort)
    if (child.exitCode === null) {
      try { child.kill('SIGTERM') } catch {}
    }
  }
}
