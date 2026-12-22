import { getEMR, init } from '@adobe/exc-app'

export function runtimeLoaderUrl (location) {
  const source = new URL(location).searchParams.get('_mr')
  if (!source) throw new Error('Open this application inside Adobe Experience Cloud; the shell runtime is missing.')
  const url = new URL(source)
  if (url.protocol !== 'https:' || url.username || url.password ||
      !/^(?:exc-unifiedcontent\.)?experience(?:-qa|-stage|-cdn|-cdn-stage)?\.adobe\.(?:com|net)$/.test(url.hostname) ||
      !url.pathname.endsWith('.js')) {
    throw new Error('Adobe Experience Cloud supplied an unsupported runtime URL.')
  }
  return url.href
}

export async function connectShell (onContext, onError) {
  if (window.self === window.top) throw new Error('Open this application inside Adobe Experience Cloud, not as a standalone page.')
  if (!getEMR()) await new Promise((resolve, reject) => {
    const url = runtimeLoaderUrl(window.location.href)
    const script = document.createElement('script')
    const timer = setTimeout(() => {
      script.remove()
      reject(new Error('The Adobe Experience Cloud runtime did not load. Reopen the application.'))
    }, 15000)
    script.src = url
    script.onload = () => { clearTimeout(timer); resolve() }
    script.onerror = () => {
      clearTimeout(timer)
      script.remove()
      reject(new Error('The Adobe Experience Cloud runtime could not be loaded.'))
    }
    document.head.append(script)
  })
  let runtime
  let disposed = false
  const context = value => {
    if (!disposed) onContext({ imsOrg: value?.imsOrg, imsToken: value?.imsToken })
  }
  const ready = value => { clearTimeout(timer); context(value) }
  const timer = setTimeout(() => {
    if (!disposed) {
      dispose()
      onError(new Error('Adobe Experience Cloud did not provide a signed-in context. Reopen the application.'))
    }
  }, 15000)
  const dispose = () => {
    disposed = true
    clearTimeout(timer)
    runtime?.off('ready', ready)
    runtime?.off('configuration', context)
  }
  const fail = error => {
    if (!disposed) {
      dispose()
      onError(error)
    }
  }
  init(value => {
    if (disposed) return
    runtime = value
    runtime.on('ready', ready)
    runtime.on('configuration', context)
    try {
      Promise.resolve(runtime.done()).catch(fail)
    } catch (error) {
      fail(error)
    }
    if (runtime.configured) ready(runtime.lastConfigurationPayload)
  })
  return dispose
}
