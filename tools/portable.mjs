// Bundle the same UI as a file:// page. No server, runtime CDN, or Python.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { zipSync } from 'fflate'
import { build } from 'vite'
import react from '@vitejs/plugin-react'
import { demoFiles } from './demo-scene.mjs'

const { output } = await build({
  configFile: false,
  publicDir: false,
  plugins: [react()],
  resolve: { alias: [{
    find: /^\.\/localize\.worker\?worker$/,
    replacement: resolve('src/localize.worker.ts') + '?worker&inline',
  }] },
  build: {
    write: false,
    assetsInlineLimit: 12 * 1024 * 1024,
    rolldownOptions: { input: 'src/portable.ts', output: { codeSplitting: false } },
  },
})
const code = output.find(f => f.type === 'chunk' && f.isEntry)
const styles = output.find(f => f.fileName.endsWith('.css'))
if (!code || !styles || output.length !== 2) {
  throw new Error('Unexpected external dependencies: ' + output.map(f => f.fileName).join(', '))
}

const files = demoFiles()
const archive = Buffer.from(zipSync(files, { level: 5 })).toString('base64')
const icon = 'data:image/svg+xml;base64,' + readFileSync('public/mark.svg').toString('base64')
const notices = readFileSync('public/THIRD_PARTY_NOTICES.txt', 'utf8') + '\n' + files['LICENSE.txt'].toString('utf8')
const scripts = '<script id="embedded-scene" type="application/octet-stream">' + archive + '</script>\n' +
  '<script id="third-party-notices" type="text/plain">' + notices.replace(/<\/script/gi, '<\\/script') + '</script>\n' +
  '<script type="module">' + code.code.replace(/<\/script/gi, '<\\/script') + '</script>'
const html = readFileSync('index.html', 'utf8')
  .replace('./mark.svg', icon)
  .replace('</head>', () => '<style>' + styles.source + '</style></head>')
  .replace('<script type="module" src="/src/main.tsx"></script>', () => scripts)
mkdirSync('release', { recursive: true })
writeFileSync('release/World-Simulator.html', html)
console.log('release/World-Simulator.html (' + (Buffer.byteLength(html) / 1024**2).toFixed(1) + ' MiB)')
