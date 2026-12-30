import { build } from 'esbuild'
import { readFileSync, writeFileSync, readdirSync } from 'node:fs'
const read = path => readFileSync(path, 'utf8')
const result = await build({
  entryPoints: ['plugin-src/worker.js'], outfile: 'im-wecom/worker.mjs',
  bundle: true, platform: 'node', format: 'esm', target: 'node22', metafile: true,
  banner: {js: "import {createRequire as createNodeRequire} from 'node:module';const require=createNodeRequire(import.meta.url);"}
})
const deps = new Set()
for (const path of Object.keys(result.metafile.inputs)) {
  const dir = path.match(/^(.*node_modules\/(?:@[^/]+\/)?[^/]+)\//)?.[1]
  if (dir) deps.add(dir)
}
const mit = read('im-wecom/LICENSE-dsh-im.txt').split('Permission is hereby granted')[1]
let notices = ''
for (const dir of deps) {
  const {name, version, license} = JSON.parse(read(dir+'/package.json'))
  const file = readdirSync(dir).find(f => /^licen[cs]e(\.|$)/i.test(f))
  const fallback = license === 'MIT' ? 'Permission is hereby granted'+mit : ''
  notices += name+' '+version+' '+license+'\n'+(file ? read(dir+'/'+file) : fallback)+'\n'
}
writeFileSync('im-wecom/THIRD-PARTY.txt', notices.trimEnd()+'\n')
writeFileSync('im-wecom/index.html', read('plugin-src/index.html')
  .replace('/*STYLE*/', () => read('plugin-src/style.css'))
  .replace('/*PANEL*/', () => read('plugin-src/settings.js')+'\n'+read('plugin-src/panel.js')))
