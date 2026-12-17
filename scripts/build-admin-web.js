const path = require('node:path')
const fs = require('node:fs')

function directRuntimeActionUrls (urls, runtime) {
  if (typeof runtime?.namespace !== 'string' || !/^[a-z0-9-]{1,63}$/.test(runtime.namespace) ||
      runtime.apiversion !== 'v1') {
    throw new Error('The publisher UI requires a configured Adobe Runtime namespace and v1 API.')
  }
  const endpoint = `https://${runtime.namespace}.adobeioruntime.net/api/v1/web/publisher-admin/api`
  return { ...urls, 'publisher-admin/api': endpoint, ...(Object.hasOwn(urls, 'api') ? { api: endpoint } : {}) }
}

module.exports = async function buildAdminWeb (config) {
  const urls = JSON.parse(fs.readFileSync(config.web.injectedConfig, 'utf8'))
  fs.writeFileSync(config.web.injectedConfig, JSON.stringify(directRuntimeActionUrls(urls, config.ow)))
  const { build } = await import('vite')
  await build({
    configFile: false,
    root: config.web.src,
    base: './',
    envDir: false,
    publicDir: false,
    build: {
      outDir: path.resolve(config.web.distProd),
      emptyOutDir: true,
      sourcemap: false
    }
  })
  return true
}

module.exports.directRuntimeActionUrls = directRuntimeActionUrls
