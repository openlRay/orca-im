import { build } from 'esbuild'
import { readFileSync, writeFileSync, readdirSync } from 'node:fs'
import { createRequire } from 'node:module'
const read = path => readFileSync(path, 'utf8')
const result = await build({
  entryPoints: ['src/host/worker.js'], outfile: 'im-wecom/worker.mjs',
  bundle: true, minify: true, lineLimit: 160, platform: 'node', format: 'esm', target: 'node22', metafile: true,
  charset: 'utf8',
  // 让钉钉的 ESM 导入复用企微和飞书使用的 Axios Node.js 入口。
  alias: {axios: createRequire(import.meta.url).resolve('axios')},
  banner: {js: "import {createRequire as createNodeRequire} from 'node:module';const require=createNodeRequire(import.meta.url);const __dirname=import.meta.dirname;"}
})
const deps = new Set()
for (const path of Object.keys(result.metafile.inputs)) {
  const dir = path.match(/^(.*node_modules\/(?:@[^/]+\/)?[^/]+)\//)?.[1]
  if (dir) deps.add(dir)
}
const mit = read('im-wecom/LICENSE-dsh-im.txt').split('Permission is hereby granted')[1]
let notices = 'Weixin iLink (openclaw-weixin 2.4.6) MIT\nCopyright (c) Tencent\n\nPermission is hereby granted'+mit+'\n'
notices += 'DingTalk device authorization and AI Card streaming (dingtalk-openclaw-connector) MIT\nCopyright (c) 2026 DingTalk Real Team\n\nPermission is hereby granted'+mit+'\n'
for (const dir of deps) {
  const {name, version, license} = JSON.parse(read(dir+'/package.json'))
  const file = readdirSync(dir).find(f => /^licen[cs]e(\.|$)/i.test(f))
  const fallback = license === 'MIT' ? 'Permission is hereby granted'+mit : ''
  notices += name+' '+version+' '+license+'\n'+(file ? read(dir+'/'+file) : fallback)+'\n'
}
writeFileSync('im-wecom/THIRD-PARTY.txt', notices.replace(/\r\n/g,'\n').trimEnd()+'\n')
writeFileSync('im-wecom/index.html', read('src/panel/index.html')
  .replace('{{VERSION}}', JSON.parse(read('im-wecom/orca-plugin.json')).version)
  .replace('/*STYLE*/', () => read('src/panel/style.css'))
  .replace('/*PANEL*/', () => ['settings.js','channels.js','panel.js'].map(file=>read('src/panel/'+file)).join('\n')))
