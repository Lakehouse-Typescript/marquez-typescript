// Writes LICENSES.txt: the licenses of all packages and fonts that are in the bundle.
const fs = require('node:fs')
const path = require('node:path')

const LINE = '-'.repeat(80)

/** The folder of the package that a file belongs to, if it comes from node_modules. */
function packageFolder(file) {
  const parts = file.split(path.sep)
  const at = parts.lastIndexOf('node_modules')
  if (at === -1) return undefined
  return parts.slice(0, at + (parts[at + 1].startsWith('@') ? 3 : 2)).join(path.sep)
}

function describe(folder) {
  const { name, version, licenses, license = licenses?.[0]?.type, author, repository } = JSON.parse(
    fs.readFileSync(path.join(folder, 'package.json'), 'utf8'),
  )
  const file = fs.readdirSync(folder).find((entry) => /^(licen[cs]e|copying)/i.test(entry))
  const holder = typeof author === 'string' ? author : author?.name
  const text = file ? fs.readFileSync(path.join(folder, file), 'utf8').trim() : `License: ${license}${holder ? `\nCopyright (c) ${holder}` : ''}`
  const source = typeof repository === 'string' ? repository : repository?.url
  return { name: `${name} ${version} (${license})${license?.startsWith('EPL') ? `, source: ${source}` : ''}`, text }
}

class LicensesPlugin {
  /** `packages` are folders of packages that are copied, and `fonts` have a `name` and a `text`. */
  constructor({ packages, fonts }) {
    this.packages = packages
    this.fonts = fonts
  }

  apply(compiler) {
    const { Compilation, sources } = compiler.webpack
    compiler.hooks.thisCompilation.tap('LicensesPlugin', (compilation) => {
      compilation.hooks.processAssets.tap({ name: 'LicensesPlugin', stage: Compilation.PROCESS_ASSETS_STAGE_ADDITIONAL }, () => {
        const folders = new Set(this.packages)
        const visit = (modules) => {
          for (const module of modules) {
            const folder = module.resource && packageFolder(module.resource)
            if (folder) folders.add(folder)
            if (module.modules) visit(module.modules)
          }
        }
        visit(compilation.modules)
        const names = new Map()
        for (const { name, text } of [...[...folders].map(describe), ...this.fonts]) {
          names.set(text, new Set([...(names.get(text) ?? []), name]))
        }
        const parts = [...names].map(([text, all]) => ({ names: [...all].sort(), text })).sort((a, b) => (a.names[0] < b.names[0] ? -1 : 1))
        const content = `The web UI of Marquez contains the following packages and fonts.\n\n${parts
          .map(({ names, text }) => `${LINE}\n${names.join('\n')}\n${LINE}\n\n${text}\n`)
          .join('\n')}`
        compilation.emitAsset('LICENSES.txt', new sources.RawSource(content))
      })
    })
  }
}

module.exports = { LicensesPlugin }
