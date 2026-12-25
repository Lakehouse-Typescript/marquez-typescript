// Builds the web UI of Marquez for this package. Run it in the folder `web` of a Marquez checkout.
const fs = require('node:fs')
const path = require('node:path')
const { createRequire } = require('node:module')
const { LicensesPlugin } = require('./licenses-plugin.cjs')
const web = process.cwd()
const need = createRequire(path.join(web, 'package.json'))
const webpack = need('webpack')
const common = need('./webpack.common.js')
const elk = path.dirname(need.resolve('elkjs/package.json'))
const CopyPlugin = need('copy-webpack-plugin')

const karla = fs.readFileSync(path.join(web, 'src/fonts/Karla/OFL.txt'), 'utf8').trim()

const rules = common.module.rules.map((rule) => {
  const test = String(rule.test)
  // Fonts keep their content when webpack handles them itself.
  if (test.includes('woff')) return { test: rule.test, type: 'asset/resource', generator: { filename: 'fonts/[name][ext]' } }
  // Without CommonJS modules only the used parts of the libraries are in the bundle.
  if (test.includes('tsx')) {
    const compilerOptions = { module: 'esnext', moduleResolution: 'node' }
    return { test: rule.test, loader: 'ts-loader', options: { transpileOnly: true, compilerOptions } }
  }
  return rule
})

module.exports = {
  ...common,
  context: web,
  mode: 'production',
  performance: { hints: false },
  module: { ...common.module, rules: [...rules, { test: /\.m?js$/, resolve: { fullySpecified: false } }] },
  output: { ...common.output, path: process.env.OUTPUT, clean: true },
  plugins: [
    new webpack.DefinePlugin({
      __DEVELOPMENT__: 'false',
      __NODE_ENV__: '"production"',
      // The server says in index.html whether it has a search index.
      __REACT_APP_ADVANCED_SEARCH__: 'window.MARQUEZ_ADVANCED_SEARCH',
      __API_URL__: '"/api/v1"',
      __API_BETA_URL__: '"/api/v2beta"',
      __TEMP_ACTOR_STR__: '"me"',
      __ROLLBAR__: 'true',
      __FEEDBACK_FORM_URL__: '"https://forms.gle/f3tTSrZ8wPj3sHTA7"',
      __API_DOCS_URL__: '"https://marquezproject.github.io/marquez/openapi.html"',
    }),
    new CopyPlugin({
      patterns: [
        { from: path.join(elk, 'lib/elk-worker.min.js'), to: 'elk-worker.min.js' },
        { from: 'src/img/favicon.png', to: 'favicon.png' },
      ],
    }),
    new LicensesPlugin({
      packages: [elk],
      fonts: [
        { name: 'Karla (OFL-1.1)', text: karla },
        {
          name: 'Source Code Pro (OFL-1.1)',
          text: karla.replace(/^Copyright.*$/m, "Copyright 2010-2019 Adobe (http://www.adobe.com/), with Reserved Font Name 'Source'."),
        },
      ],
    }),
  ],
}
