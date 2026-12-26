import { createSdkController } from './sdk-controller.mjs'

function post(message) {
  if (process.connected) {
    try { process.send(message) } catch {}
  }
}

const controller = createSdkController({ emit: post })
let owned = null
let closing = false
let latestReadOnly

async function shutdown() {
  if (closing) return
  closing = true
  controller.dispose()
  try { await owned?.close() } catch {}
  process.exit(0)
}

let queue = Promise.resolve()
process.on('message', message => {
  if (!message || typeof message !== 'object') return
  if (message.type === 'close') {
    void shutdown()
    return
  }
  if (message.type === 'permissions') {
    latestReadOnly = message.readOnly
    controller.setReadOnly(message.readOnly)
    return
  }
  const run = async () => {
    try {
      let result
      if (message.type === 'start') {
        const init = latestReadOnly === undefined ? message.init : { ...message.init, readOnly: latestReadOnly }
        result = await controller.start(init, null, session => { owned = session })
      } else if (message.type === 'send') {
        result = await controller.send(message.method, message.params ?? {})
        await controller.settleWatchers()
      } else if (message.type === 'invoke') result = await controller.invoke(message.action, message.params ?? {})
      else throw new Error(`unknown message type: ${message.type}`)
      post({ type: 'result', id: message.id, result: controller.encode(result ?? null) })
    } catch (error) {
      post({
        type: 'result',
        id: message.id,
        error: { message: error instanceof Error ? error.message : String(error), code: error?.code },
      })
    }
  }
  queue = queue.then(run, run)
})
process.on('disconnect', () => { void shutdown() })
process.on('SIGTERM', () => { void shutdown() })
