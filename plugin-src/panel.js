const $ = selector => document.querySelector(selector)
const esc = text => String(text ?? '').replace(/[&<>"']/g, c => '&#'+c.charCodeAt(0)+';')
const logo = `<svg aria-hidden="true" width="64" height="64" viewBox="0 0 24 24"><path stroke="#3370ff" stroke-linejoin="round" stroke-linecap="round" stroke-width="2.35" fill="none" d="M17.7 14.5c1.05-1.12 1.65-2.52 1.65-4.03 0-3.82-3.58-6.92-8-6.92s-8 3.1-8 6.92 3.58 6.92 8 6.92c1.17 0 2.28-.22 3.28-.62"/><path fill="#07C160" d="M16.1 15.15c.7-.7 1.83-.7 2.53 0s.7 1.83 0 2.53-1.83.7-2.53 0-.7-1.83 0-2.53Z"/><path fill="#FFB800" d="M19.25 13.45a1.36 1.36 0 1 1 1.92 1.92 1.36 1.36 0 0 1-1.92-1.92Z"/><path fill="#FF7A00" d="M19.55 18.05a1.16 1.16 0 1 1 1.64 1.64 1.16 1.16 0 0 1-1.64-1.64Z"/><path fill="#3370FF" d="M15.25 18.75a.92.92 0 1 1 1.3 1.3.92.92 0 0 1-1.3-1.3Z"/></svg>`
$('#brand').innerHTML = logo
const rpc = (op, input={}) => orca.plugin.request('im',JSON.parse(JSON.stringify({...input,op})))
const labels = {idle:'已断开', connecting:'正在连接', online:'运行正常', pairing:'等待配对', reconnecting:'正在重连', taken:'已被接管', error:'连接未就绪'}
const errors = {
  CHANGED:'最近私聊已变化，请重新检查并核对收件人。',
  SYNC:'请选择已聊的私聊目标。群聊或未知目标不能同步。',
  PREFERENCES:'请检查重复或空白的用户 ID、命令、模型和附件限制。',
  BOT:'请先选择要关联的 Orca Bot。',
  PROCESS:'无法核查旧桥接进程，未连接。请核对本机进程访问权限。',
  LEGACY:'旧桥接仍在运行。请先确认没有在途任务，再在旧终端按 Ctrl+C，然后重试。',
  BUSY:'请等待此机器人完成任务或配对。',
  NETWORK:'网络连接中断，请检查网络后重试。',AUTH:'认证失败，请核对 Bot ID 和 Secret 后重新接入。',
  NO_LEGACY:'没有找到权限正确的旧绑定，请手动接入。', TAKEN:'其他客户端已接管，已停止自动重连。请先退出另一客户端。',
  CONFIG:'请核对 Bot ID、Secret 和专属会话。', SESSION:'专属会话不可用或仍在工作，请在 Orca 中核查。',
  STORAGE:'无法读写本机配置，请检查插件权限后重试。', KEYRING:'系统钥匙串保护不可用，已禁止保存和连接。恢复后请重启插件。',
  EXPIRED:'配对超时，请重新连接生成新配对码。', QR:'暂时无法获取企业微信授权，请重试或手动接入。',
  QR_EXPIRED:'二维码已失效，请重新生成。',DUPLICATE:'该机器人或会话已绑定，请选择已有接入或使用新的专属会话。',
  DELIVERY:'未能确认任务归属或发送结果。请先检查专属会话，避免重复执行。',HOST:'无法读取机器人状态，请检查插件权限。'
}
let model={profiles:[],state:'idle'}, page='', scan, previous, busy=false, qrTimer, opened=new Set(), removing
const adding = () => model.selected && !model.profiles.some(p=>p.key===model.selected)
let choices=[]
const selector = (bots,current) => '<select name="orcaId" required><option value="">请选择 Orca Bot</option>'+bots.map(b=>'<option value="'+esc(b.id)+'" '+(b.id===current?'selected ':'')+(b.disabled?'disabled':'')+'>'+esc(b.name)+' · '+esc(b.id.slice(-6))+(b.paused?'（已暂停）':b.disabled?'（不可用）':'')+'</option>').join('')+'</select>'
const button = (op,label,kind='',disabled=false) => `<button type="button" class="ddt-button" data-op="${op}" data-kind="${kind}" ${disabled?'disabled':''}>${label}</button>`
const actions = html => '<div class="dim-viewActions">'+html+'</div>'
const card = (body,cls='') => '<section class="dim-surfaceCard '+cls+'">'+body+'</section>'
function notice(code) {
  const el=$('#notice')
  el.hidden=!code
  el.className='dim-statusNotice'
  el.textContent=errors[code] || code || ''
}
function timeLeft() {
  const expires = scan?.expires || model.pairing?.expires
  if (!expires || !$('#clock')) return
  const secs=Math.max(0,Math.ceil((expires-Date.now())/1000))
  $('#clock').textContent=Math.floor(secs/60)+':'+String(secs%60).padStart(2,'0')
  if ($('#bar')) $('#bar').style.width=secs/3+'%'
  if (!secs && scan) { cancelQR().catch(()=>{}); page='qrError'; render(); notice('QR_EXPIRED') }
}
setInterval(timeLeft,1000)
function account(p) {
  const {state,active,reason}=p
  const linked=choices.find(b=>b.id===p.orcaId)
  const tone=state==='online'?'success':state==='error'?'error':'warning'
  const checked=new Date(p.changed).toLocaleTimeString('zh-CN',{hour12:false})
  const controls=['online','connecting','reconnecting'].includes(state)
    ? (state==='online'?button('check','检查连接','',active):'')+button('disconnect','断开连接','',active)
    : button('retry',state==='idle'?'连接':'重试连接','',active)
  return `<details class="dim-botCard dim-botCardBody" data-key="${esc(p.key)}" ${opened.has(p.key)?'open':''}>
  <summary class="dim-botCardTop"><div class="dim-botIdentity"><div class="dim-botAvatar">${logo}</div><div class="dim-botName"><div class="aliasRow"><h3>${esc(p.name)}</h3><button class="link" data-op="rename" title="修改别名" aria-label="修改别名"><svg viewBox="0 0 24 24" width="15" height="15" stroke="currentColor" stroke-width="1.8" fill="none" stroke-linejoin="round"><path d="M15 5l4 4M4 20l5-1L21 7a2.8 2.8 0 0 0-4-4L5 15z"/></svg></button></div><p>${esc(linked?.name || p.orcaName || '待核验')} · ${esc(p.bot)}</p></div></div>
  <div class="dim-botCardTools"><div class="dim-botHealthGroup"><span class="dim-botHealth"><i class="dim-healthDot" data-tone="${tone}"></i>${labels[state]}</span><small>最近检查 ${checked}</small></div>
  <span class="toggle"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="3"/><path d="M9 4l1-2h4l1 2 3 2 2 0 2 4-2 2 0 2 1 2-2 3-3 0-2 2-4 0-2-2-3 0-2-3 1-2 0-3-2-2 2-3 3 0Z"/></svg><svg class="chevron" width="12" height="16" viewBox="0 0 12 16" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M2 6 6 10 10 6"/></svg></span></div></summary>
  <div class="settings stack">${reason?'<p role="alert">'+esc(errors[reason])+'</p>':''}
  <div class="row binding"><label class="dim-credentialField"><span>关联 Orca Bot · ${choices.filter(b=>!b.disabled).length} 个可用</span>${selector(choices,p.orcaId)}</label>${button('choose','更换','',active || !choices.length)}</div>
  <div class="row">专属会话 <code>${esc(p.title || '')} ${esc(p.session)}</code></div>
  <div class="row">新会话模型 <span>${esc([p.model || '跟随 Bot 默认',p.effort].filter(Boolean).join(' · '))}</span></div>
  ${button('settings','更多设置')}
  <div class="row">${p.access?'已配置其他访问 · 本人':'仅本人私聊'} <code>${esc(p.owner)}</code></div>
  <div class="row">任务模式 <span>${active?'处理中 · '+active:'敏感操作单次授权'}</span></div>
  <details class="diagnostic"><summary>连接诊断</summary><p>企业微信 · WebSocket · ${labels[state]}<br>状态码 ${esc(reason || '—')}<br>最近检查 ${checked} · ${state==='online'?'随 Orca 恢复连接':'未在线'}</p>${p.lastError?'<p>上次消息异常 '+esc(p.lastError.code)+' · '+new Date(p.lastError.time).toLocaleString()+'</p>':''}${button('copy','复制诊断信息')}</details>
  ${removing===p.key ? '<strong>移除此机器人？</strong><p>将断开连接，删除插件内的凭据和会话映射。企业微信机器人和旧终端绑定会保留。</p>'+actions(button('keep','保留机器人')+button('remove','确认移除接入','danger')) : actions(controls+button('askRemove','移除接入','danger',!!active))}
  </div></details>`
}
function render() {
  const {state,profiles,reason,pairing}=model

  const manual=page==='manual'
  const tools=$('.dim-credentialButton')
  tools.setAttribute('aria-pressed',String(manual))
  tools.querySelector('span').textContent=manual?'收起凭据':'手动接入'
  const pending=!!(adding() || scan || page==='starting')
  tools.disabled=!!(model.locked || pending)
  $('.dim-scanButton').disabled=tools.disabled
  $('.dim-scanButton span').textContent=pending?'正在接入':'扫码接入机器人'
  $('.dim-onlineBadge').hidden=!profiles.length
  $('.dim-onlineBadge').textContent=profiles.filter(p=>p.state==='online').length+' / '+profiles.length+' 在线'
  $('#list').innerHTML=profiles.length?'<h2>已接入的机器人 <span class="help" title="每个机器人独立连接，使用各自专属会话">?</span></h2>'+profiles.map(account).join(''):''
  const stage=$('#stage')
  notice(adding() || model.locked || !profiles.length ? reason : null)
  if (manual) return
  if (page==='starting') {
    stage.innerHTML=card('<div class="dim-specialView" aria-busy="true"><div class="spinner"></div>正在申请企业微信二维码…</div>')
    return
  }
  if (scan) {
    stage.innerHTML=card(`<div class="dim-surfaceBody dim-qrLayout"><div class="dim-qrColumn">
    <div class="dim-qrFrame"><img alt="用于绑定企业微信机器人的一次性二维码" src="${esc(scan.image)}"></div>
    <div class="dim-countdown"><div class="dim-countdownTop">当前二维码有效时间<strong id="clock"></strong></div><div class="dim-progress"><span id="bar"></span></div></div></div>
    <div class="dim-qrCopy"><span class="dim-stateLabel"><i class="dim-stateDot" data-tone="warning"></i>等待企业微信 App 扫码</span>
    <h3>使用企业微信 App 完成智能机器人授权</h3><p>腾讯官方页面会创建一个智能机器人，并把连接凭据安全交给本机 Orca。</p>
    <ol class="dim-steps"><li>打开企业微信 App，扫描二维码</li><li>在腾讯授权页面确认创建智能机器人</li><li>返回这里等待连接完成</li></ol>
    ${actions(button('newQR','重新生成二维码')+button('cancel','取消'))}</div></div>`)
  } else if (page==='qrError') {
    stage.innerHTML=card('<div class="dim-inlineError"><h3>企业微信机器人没有绑定完成</h3>'+actions(button('newQR','重新生成二维码','primary')+button('cancel','关闭'))+'</div>')
  } else if (state==='pairing' && pairing) {
    const selected=$('#stage select')?.value
    const access=$('#stage [name=access]')?.value || 'open'
    const mode='<label class="dim-credentialField">访问模式<select name="access">'+options([['open','开放私聊和群聊（含命令）'],['owner','仅本人私聊']],access)+'</select></label><p>开放后其他人可与 Bot 对话。敏感操作仅允许本人私聊授权。</p>'
    const target=model.awaitingBot?'<label class="dim-credentialField">关联 Orca Bot'+selector(choices,selected)+'</label>':''
    stage.innerHTML=card(`<div class="dim-surfaceBody stack"><span class="dim-stateLabel"><i class="dim-stateDot" data-tone="warning"></i>仅本人私聊 · <strong id="clock"></strong></span>
    ${pairing.candidate?'<h3>确认绑定本人账号</h3><p>仅在刚才是你本人发送配对码时确认。</p><code>'+esc(pairing.candidate)+'</code>'+target+mode+actions(button('confirm','确认是我','primary')+button('disconnect','取消')):
    '<h3>用本人企业微信私聊机器人</h3><p>在两分钟内仅发送以下一次性配对码。请勿转发。</p><code>'+esc(pairing.code)+'</code>'+actions(button('disconnect','取消配对'))}</div>`)
  } else if (adding() && ['connecting','reconnecting'].includes(state)) {
    stage.innerHTML=card('<div class="dim-specialView"><div class="spinner"></div><h3>'+(model.awaitingBot?'企业微信已授权，正在连接机器人':labels[state]+'机器人')+'</h3>'+actions(button('disconnect','取消连接','',!!model.active))+'</div>')
  } else if (['error','taken'].includes(state) && !profiles.some(p=>p.key===model.selected)) {
    stage.innerHTML=card('<div class="dim-inlineError"><h3>企业微信机器人没有绑定完成</h3><code>'+esc(reason)+'</code>'+actions(button(model.selected?'retry':'refresh','重试连接','primary',model.locked)+button('disconnect','关闭'))+'</div>')
  } else if (!profiles.length) {
    stage.innerHTML=card(`<div class="dim-surfaceBody dim-emptyView"><div class="dim-emptyCopy">
    <div class="dim-stateLabel"><i class="dim-stateDot"></i>尚未绑定企业微信机器人</div>
    <h3>使用企业微信 App 扫码创建智能机器人</h3>
    <p>扫码由腾讯官方页面完成，不需要手动填写 Bot ID 或 Secret。已有机器人可手动接入。</p>
    ${actions(button('qr','生成企业微信二维码','primary',model.locked)+button('legacy','沿用本机绑定','',model.locked))}</div>
    <div class="dim-emptyBrand">${logo}</div></div>`)
  } else stage.innerHTML=''
  timeLeft()
}
async function form(type) {
  previous=null
  const old=type==='legacy'
  const info=await rpc(old?'legacy':'bots')
  if(info.error) return notice(info.error)
  if(old) previous=info
  else choices=info.bots
  page='manual'
  render()
  const field=(title,html)=>'<label class="dim-credentialField"><span>'+title+'</span>'+html+'</label>'
  $('#stage').innerHTML=card(`<h3 class="dim-credentialTitle">${old?'沿用本机绑定':'手动接入企业微信机器人'}</h3>
    <form class="dim-credentialForm" autocomplete="off">
    ${old?'<div class="row wide">Bot ID '+esc(info.bot)+' · 本人 '+esc(info.owner)+' · 会话 '+esc(info.session)+'</div>':
      field('Bot ID','<input name="botId" required maxlength="512" placeholder="填写企业微信智能机器人 Bot ID">')}
    ${field('Secret','<input name="secret" type="password" autocomplete="new-password" required maxlength="1024" placeholder="填写企业微信智能机器人 Secret">')}
    ${field('机器人名称','<input name="name" maxlength="32" placeholder="企业微信机器人">')}
    ${old?'':field('关联 Orca Bot',selector(info.bots))}
    <p class="note wide">先停止同一机器人的旧客户端。新接入会创建独立私聊，沿用所选 Bot 的工具和权限。凭据仅在本机钥匙串保护下保存。</p>
    ${old?'<label class="wide"><input type="checkbox" name="confirmed" required> 我已核对并确认沿用此机器人、本人和专属会话</label>':''}
    <div class="dim-viewActions dim-credentialActions"><button class="ddt-button" data-kind="primary" disabled>绑定并连接</button>${button('cancel','取消')}</div></form>`,'dim-credentialPanel')
  const f=$('#stage form')
  f.oninput=()=>{f.querySelector('[data-kind=primary]').disabled=!f.checkValidity()}
  f.onsubmit=e=>{
    e.preventDefault()
    const data=Object.fromEntries(new FormData(f))
    f.elements.secret.value=''
    work(async()=>{
      const result=await rpc(old?'import':'bind',{...data,confirmed:!!data.confirmed,key:previous?.key || ''})
      if(result.error) { f.oninput(); return notice(result.error) }
      page=''
      apply(result)
    })
  }
}
function apply(result) {
  if(result.error) return notice(result.error)
  if(result.selected && result.selected!==model.selected) opened.add(result.selected)
  model=result
  render()
}
async function refresh(reload=false) {
  const result=await rpc('state')
  if((reload && result.profiles.length) || (result.awaitingBot && result.pairing?.candidate && !model.pairing?.candidate)) choices=(await rpc('bots')).bots || []
  apply(result)
}
async function cancelQR() {
  clearTimeout(qrTimer)
  const attemptId=scan?.attemptId
  scan=null
  if(attemptId)await rpc('cancelQR',{attemptId})
}
async function newQR() {
  page='starting'
  await cancelQR()
  render()
  const result=await rpc('qr').catch(()=>({error:'QR'}))
  if(result.error){ page='qrError';render();return notice(result.error) }
  page=''
  scan=result
  render()
  const poll=async()=>{
    if(scan!==result)return
    try {
      const reply=await rpc('poll',{attemptId:result.attemptId})
      if(scan!==result)return
      if(reply.waiting){qrTimer=setTimeout(poll,result.pollIntervalMs || 3000);return}
      scan=null
      if(reply.error){page='qrError';render();notice(reply.error)}
      else apply(reply)
    } catch {if(scan===result){scan=null;page='qrError';render();notice('QR')}}
  }
  qrTimer=setTimeout(poll,result.pollIntervalMs || 3000)
}
async function work(fn) {
  if(busy)return
  busy=true
  notice('')
  $('main').inert=true
  try {await fn()} catch {notice('HOST')} finally {busy=false;$('main').inert=false}
}
document.addEventListener('toggle',e=>{
  const key=e.target.dataset.key
  if(key && e.target.isConnected) e.target.open?opened.add(key):opened.delete(key)
},true)
document.addEventListener('click',e=>{
  const el=e.target.closest('[data-op]')
  if(!el)return
  e.preventDefault()
  const op=el.dataset.op
  const key=el.closest('[data-key]')?.dataset.key || model.selected
  work(async()=>{
    if(op==='settings')return settingsDialog(model.profiles.find(p=>p.key===key))
    if(op==='copy'){
      const text=el.closest('.diagnostic').querySelector('p').innerText
      try{await navigator.clipboard.writeText(text);notice('诊断信息已复制。')}
      catch{notice(text)}
      return
    }
    if(op==='choose'){
      const dialog=$('#switch')
      const p=model.profiles.find(p=>p.key===key)
      const id=el.closest('[data-key]').querySelector('select').value
      const target=choices.find(b=>b.id===id && !b.disabled)
      if(!target || id===p.orcaId)return notice('请先在卡片中选择其他可用的 Orca Bot。')
      $('#switchTitle').textContent='将「'+p.name+'」关联到「'+target.name+'」？'
      dialog.returnValue=''
      dialog.onclose=()=>{if(dialog.returnValue==='save')work(async()=>apply(await rpc('switch',{key,orcaId:id,confirmed:true})))}
      dialog.showModal()
      return
    }
    if(op==='rename'){
      const dialog=$('#alias')
      $('#aliasName').value=model.profiles.find(p=>p.key===key).name
      dialog.returnValue=''
      dialog.onclose=()=>{if(dialog.returnValue==='save')work(async()=>apply(await rpc('rename',{key,name:$('#aliasName').value})))}
      dialog.showModal()
      return
    }
    if(op==='refresh')return refresh(true)
    if(op==='qr'||op==='newQR')return newQR()
    if(op==='manual' && page!=='manual' || op==='legacy')return form(op)
    if(op==='cancel'||op==='manual'){
      await cancelQR()
      page='';return render()
    }
    if(op==='askRemove'||op==='keep'){removing=op==='keep'?null:key;return render()}
    const orcaId=$('#stage [name=orcaId]')?.value
    if(op==='confirm' && model.awaitingBot && !orcaId)return notice('BOT')
    const reply=await rpc(op,{key:op==='confirm'?model.pairing.code:key,orcaId,access:$('#stage [name=access]')?.value,confirmed:op==='confirm'||op==='remove'})
    if(op==='remove')removing=null

    apply(reply)
    if(op==='check'&&!reply.error){
      notice('连接正常，专属会话可用。')
      if(!reply.testTarget)return
      const dialog=$('#testMessage')
      const p=reply.profiles.find(item=>item.key===key)
      $('#testRecipient').textContent='是否通过「'+p.name+'」向最近私聊账号 '+p.lastDirect+' 发送「IM for Orca 连接测试成功」？'
      dialog.returnValue=''
      dialog.onclose=()=>{
        if(dialog.returnValue==='send')work(async()=>{
          const sent=await rpc('testMessage',{key,destination:reply.testTarget,confirmed:true})
          notice(sent.delivered?'已发送连接测试消息。':sent.error)
        })
      }
      dialog.showModal()
    }
  })
})
orca.plugin.on('im.changed',()=>refresh().catch(()=>notice('HOST')))
refresh(true).catch(()=>notice('HOST'))
