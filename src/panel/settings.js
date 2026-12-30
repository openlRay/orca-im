const fieldLabels={channel:'渠道',conversationType:'会话类型',senderId:'发送者 ID',senderName:'发送者名称',conversationTitle:'会话标题',chatId:'聊天 ID',threadId:'话题 ID',botId:'机器人 ID',sentAt:'发送时间'}
const scopes={direct:'私聊',group:'群聊'}
const options=(items,value)=>items.map(([id,label])=>`<option value="${esc(id)}" ${value===id?'selected':''}>${esc(label)}</option>`).join('')
const checkbox=(name,label,checked)=>`<label class="check"><input type="checkbox" name="${name}" ${checked?'checked':''}>${label}</label>`
function accessSection(key,scope){
  const user=(u={})=>`<div class="member"><input placeholder="平台用户 ID" aria-label="用户 ID" value="${esc(u.id)}">
    <select aria-label="命令权限">${options([['no','指定命令'],['yes','全部命令']],u.canExecuteCommands?'yes':'no')}</select>
    <button type="button" aria-label="移除此用户">×</button>
    <input class="wide" aria-label="允许的命令" placeholder="留空禁止命令，或填写 /help /status" value="${esc(u.commandAllowlist?.join(' '))}"></div>`
  const users=(kind,list)=>`<div class="stack" data-kind="${kind}"><div class="members stack">${list.map(user).join('')}</div>
    <button type="button" class="addUser">＋ 添加用户</button><template>${user()}</template></div>`
  return `<fieldset id="${key}Access" class="stack"><legend>${scopes[key]}访问</legend>
    <select name="${key}Mode" aria-label="${scopes[key]}访问方式">${options([['allowlist','仅白名单用户'],['open','允许所有用户']],scope.mode)}</select>
    <div class="stack open">${checkbox(key+'Commands','默认允许执行全部命令',scope.open.defaultCanExecuteCommands)}
      <label>默认允许的例外命令<input name="${key}Exceptions" value="${esc(scope.open.commandAllowlist?.join(' '))}" placeholder="/status /help"></label>
      <strong>用户命令权限例外</strong>${users('open',scope.open.commandPermissionOverrides)}</div>
    <div class="stack allowlist"><p>按${key==='group'?'群成员':'联系人'} userid 添加，指定命令留空时只允许普通消息。</p>${users('allowlist',scope.allowlist.users)}</div>
  </fieldset>`
}
function contextSection(key,scope){
  return `<fieldset class="stack"><legend>${scopes[key]}上下文</legend>
    ${checkbox(key+'Enabled','启用上下文增强',scope.enabled)}
    <div class="fields">${Object.entries(fieldLabels).map(([id,label])=>checkbox(key+id,label,scope.fields.includes(id))).join('')}</div>
    <label>增强提示词<textarea name="${key}Guidance" rows="4" maxlength="8000">${esc(scope.guidance)}</textarea></label>
    <div>${['填入示例','清空'].map(name=>`<button type="button" data-guide="${key}">${name}</button>`).join(' ')}</div></fieldset>`
}
function ownerBinding(dialog,key,submit,warn){
  const box=dialog.querySelector('#ownerBinding')
  const start=box.querySelector('#startOwner')
  const steps=box.querySelector('#ownerSteps')
  const code=box.querySelector('code')
  const copy=box.querySelector('#copyOwner')
  const confirm=box.querySelector('#confirmOwner')
  const hint=box.querySelector('[role=status]')
  let attempt,timer
  function cancel(){
    clearTimeout(timer)
    if(attempt)rpc('pairOwner',{key,action:'cancel',attemptId:attempt.attemptId}).catch(()=>{})
    attempt=null
    confirm.onclick=null
    steps.hidden=true
    start.hidden=false
    code.textContent=hint.textContent=''
  }
  dialog.onclose=()=>{
    window.removeEventListener('pagehide',cancel)
    cancel()
  }
  window.addEventListener('pagehide',cancel)
  box.querySelector('#cancelOwner').onclick=cancel
  copy.onclick=async()=>{
    try{await navigator.clipboard.writeText(code.textContent);copy.textContent='已复制'}
    catch{warn('请手动复制完整配对码。')}
  }
  start.onclick=async()=>{
    warn('')
    start.disabled=true
    const result=await rpc('pairOwner',{key,action:'start'}).catch(()=>({error:'HOST'}))
    start.disabled=false
    if(!result.attemptId)return warn(errors[result.error] || errors.HOST)
    attempt=result
    if(!dialog.open || !box.isConnected)return cancel()
    start.hidden=confirm.hidden=true
    steps.hidden=copy.hidden=code.hidden=false
    copy.textContent='复制配对码'
    code.textContent=result.code
    hint.textContent='请在两分钟内用本人企微私聊此机器人，只发送下方整行内容。请勿转发。'
    async function poll(){
      const {attemptId}=result
      const reply=await rpc('pairOwner',{key,action:'check',attemptId}).catch(()=>({error:'HOST'}))
      if(attempt!==result)return
      if(reply.error || Date.now()>=result.expires){
        cancel()
        return warn(errors[reply.error] || errors.PAIR)
      }
      if(reply.candidate && confirm.hidden){
        code.textContent=''
        code.hidden=copy.hidden=true
        hint.textContent='企微 userid 为「'+reply.candidate+'」。请核对账号，仅在刚才由你本人发送时确认。'
        confirm.hidden=false
        confirm.onclick=()=>submit('pairOwner',{action:'confirm',attemptId,candidate:reply.candidate})
      }
      timer=setTimeout(poll,1000)
    }
    poll()
  }
}
async function settingsDialog(p){
  const info=await rpc('settings',{key:p.key})
  if(info.error)return notice(info.error)
  const {settings:s,choices:history,current,models,targets=[]}=info
  const dialog=$('#preferences')
  const editChannel=['slack','telegram','discord'].includes(p.channel)
  const cardChannel=['feishu','dingtalk'].includes(p.channel)
  const labels=['通用','访问设置','上下文增强','附件','会话','主动投递']
  dialog.innerHTML=`<form class="stack">
  <h2>${esc(p.name)} · 更多设置</h2>
  <nav>${labels.map((label,i)=>`<button type="button" data-tab="${i}">${label}</button>`).join('')}</nav>
  <section class="stack">
    <label>任务运行时的新消息处理方式<select name="busy">${options([['queue','排队'],['steer','插话']],s.busy)}</select></label>
    ${checkbox('progress',editChannel?'在原消息更新任务进度':cardChannel?'用卡片显示任务进度和结果（关闭后仅发文字）':'原地更新任务进度',s.progress)}
    ${checkbox('late','流超时后向原聊天补发本次结果',s.late)}
    <p>启用后记录任务回执，重启后核对原会话再补发。发送结果不明时不重发。</p>
    <div class="row">工作区与身份 <strong>${esc(p.orcaName)}</strong></div>
    <label>新会话模型<select name="model">${options([['','跟随 Bot 默认'],...models.map(m=>[m.id,m.label])],s.model)}</select></label>
    <label>推理等级<select name="effort"></select></label>
    <p>只影响之后新建的会话。不会修改 Bot 的全局设置或权限。</p>
  </section>
  <section class="stack">
    ${p.channel==='wecom'?`<fieldset class="stack" id="ownerBinding"><legend>机器人主人</legend>
      ${p.owner?'<div class="row">已绑定本人 <code>'+esc(p.owner)+'</code></div>':p.state!=='online'?'<p>连接机器人后可绑定本人身份。</p>':`
      <p>绑定后，本人私聊可执行任务、授权敏感操作和回传文件。群聊权限不变。请先保存其他设置。</p>
      <button type="button" id="startOwner">绑定本人身份</button>
      <div class="stack" id="ownerSteps" hidden>
        <p role="status"></p><code></code>
        <button type="button" id="copyOwner">复制配对码</button>
        <button type="button" class="ddt-button" data-kind="primary" id="confirmOwner" hidden>确认绑定为主人</button>
        <button type="button" id="cancelOwner">取消配对</button>
      </div>`}</fieldset>`:''}
    <p>${p.owner?'本人私聊保留管理权。':'当前接入没有本人身份，白名单仅授予消息和命令访问权。'}开放后其他人可使用关联 Bot，请确认其工具权限。每个联系人、每个群各有独立会话，群内共享上下文。</p>
    ${Object.keys(scopes).map(k=>accessSection(k,s.access[k])).join('')}</section>
  <section class="stack"><p>仅附加消息中已有的字段。选中的信息会发送给模型并进入会话历史。</p>
    ${Object.keys(scopes).map(k=>contextSection(k,s.context[k])).join('')}</section>
  <section class="stack">
    ${[['maxImages','每条消息最多附件数',50],['maxMB','单个附件上限（MB）',100],['days','接收文件保留天数',365]].map(([k,label,max])=>`<label>${label}<input name="${k}" type="number" value="${s[k]}" min="1" max="${max}" required></label>`).join('')}
    <p>图片和文件保存在本机，Orca 通过路径读取。${p.owner?'本人私聊发送 /file 查看结果文件回传方法。':''}</p>
  </section>
  <section class="stack">
    <label>本人专属会话<select name="session">${options(history.map(c=>[c.id,c.title+' · '+c.id.slice(-6)]),current)}</select></label>
    <button type="button" id="resume">切换到所选会话</button>
    <label>新会话标题<input name="newTitle" maxlength="48" placeholder="专属私聊"></label>
    <button type="button" id="createSession">创建并切换</button>
    <p>切换时会重连此机器人，旧历史保留。请先保存其他页的修改。</p>
  </section>
  <section class="stack">
    <label>已聊会话<select name="known">${options([['','选择会话或下方手填'],...targets.map(t=>[t.id,(t.owner?'本人':t.type==='group'?'群聊':'私聊')+' · '+t.id])],s.destination)}</select></label>
    <label>目标 ID<input name="destination" placeholder="userid 或群 chatid" value="${esc(s.destination)}"></label>
    ${checkbox('sync','同步此私聊在 Orca 的新问答',s.sync)}
    <p>仅支持已聊的私聊。开启后将该会话在 Orca 的新提问与最终回复发给所选联系人，请确认不含敏感内容。每 15 秒检查最近一轮。</p>
    <label>主动发送内容<textarea name="outgoing" rows="3" maxlength="4000"></textarea></label>
    <button type="button" id="deliver">核对并发送</button><p id="recipient"></p>
  </section>
  <p role="alert"></p>
  <footer><button type="button" id="dismiss">取消</button><button type="submit" class="ddt-button" data-kind="primary">保存</button></footer>
  </form>`
  if(p.owner===null)dialog.querySelector('[data-tab="4"]').hidden=true
  if(p.channel && p.channel!=='wecom'){
    dialog.querySelector('[data-tab="3"]').hidden=true
    if(!cardChannel && !editChannel)dialog.querySelector('[name=progress]').closest('label').hidden=true
  }
  if(p.channel==='imessage')dialog.querySelector('[name=directMode]').disabled=true
  if(['weixin','imessage','wecomApp'].includes(p.channel)){
    dialog.querySelector('#groupAccess').hidden=true
    dialog.querySelectorAll('section')[2].querySelector('fieldset:last-child').hidden=true
  }
  const form=dialog.querySelector('form')
  const f=form.elements
  const error=form.querySelector('[role=alert]')
  const warn=text=>{error.textContent=text}
  const commands=text=>text.trim().split(/[\s,，]+/).filter(Boolean)
  const tab=i=>{
    form.querySelectorAll('[data-tab]').forEach((b,n)=>b.setAttribute('aria-pressed',n===i))
    form.querySelectorAll('section').forEach((el,n)=>el.hidden=n!==i)
    form.querySelector('[type=submit]').hidden=i===4
    warn('')
  }
  tab(0)
  for(const key of Object.keys(scopes)){
    const mode=f[key+'Mode']
    mode.onchange=()=>{
      for(const kind of ['open','allowlist'])$('#'+key+'Access .'+kind).hidden=mode.value!==kind
    }
    mode.onchange()
  }
  f.model.onchange=()=>{
    const efforts=models.find(m=>m.id===f.model.value)?.efforts || []
    f.effort.innerHTML=options([['','默认'],...efforts.map(e=>[e,e])],f.model.value===s.model?s.effort:'')
  }
  f.model.onchange()
  if(!models.length)f.model.disabled=f.effort.disabled=true
  async function submit(op,input){
    dialog.inert=true
    try{
      const result=await rpc(op,{key:p.key,confirmed:true,...input})
      if(result.error)return warn(errors[result.error] || result.error)
      dialog.close()
      apply(result)
    }catch{warn(errors.HOST)}finally{dialog.inert=false}
  }
  if(form.querySelector('#startOwner'))ownerBinding(dialog,p.key,submit,warn)
  const reset=()=>{$('#recipient').textContent='';$('#deliver').textContent='核对并发送'}
  f.known.onchange=()=>{f.destination.value=f.known.value;reset()}
  f.outgoing.oninput=f.destination.oninput=reset
  form.onclick=async e=>{
    const b=e.target.closest('button')
    if(!b)return
    if(b.dataset.tab)tab(+b.dataset.tab)
    if(b.id==='dismiss')dialog.close()
    if(b.id==='deliver'){
      const destination=f.destination.value.trim(),text=f.outgoing.value.trim()
      if(!destination || !text)return warn('请填写目标和内容。')
      if(!$('#recipient').textContent){
        $('#recipient').textContent='确认立即向 '+destination+' 发送以上内容？'
        b.textContent='确认发送'
        return
      }
      reset()
      b.disabled=true
      try{
        const reply=await rpc('deliver',{key:p.key,destination,text,confirmed:true})
        if(reply.delivered)f.outgoing.value=''
        warn(reply.delivered?'已发送':errors[reply.error] || errors.DELIVERY)
      }catch{warn(errors.DELIVERY)}finally{b.disabled=false}
    }
    if(b.id==='resume'){
      if(!f.session.value || f.session.value===current)return warn('请先选择另一个会话。')
      submit('navigate',{session:f.session.value})
    }
    if(b.id==='createSession')submit('navigate',{name:f.newTitle.value})
    if(b.classList.contains('addUser'))b.previousElementSibling.append(b.nextElementSibling.content.cloneNode(true))
    if(b.closest('.member'))b.closest('.member').remove()
    if(b.dataset.guide)f[b.dataset.guide+'Guidance'].value=b.textContent==='清空'?'':'仅根据当前消息中提供的来源字段理解上下文，不猜测缺少的字段。'
  }
  form.addEventListener('invalid',()=>tab(3),true)
  form.onsubmit=e=>{
    e.preventDefault()
    const settings={destination:f.destination.value.trim(),sync:f.sync.checked,busy:f.busy.value,progress:f.progress.checked,late:f.late.checked,
      model:f.model.disabled?s.model:f.model.value,effort:f.effort.disabled?s.effort:f.effort.value,
      days:+f.days.value,maxImages:+f.maxImages.value,maxMB:+f.maxMB.value,access:{},context:{}}
    for(const k of Object.keys(scopes)){
      const users=kind=>Array.from(form.querySelectorAll('#'+k+'Access .'+kind+' .member'),row=>({
        id:row.querySelector('input').value.trim(),canExecuteCommands:row.querySelector('select').value==='yes',
        commandAllowlist:commands(row.querySelector('input.wide').value)
      }))
      settings.access[k]={mode:f[k+'Mode'].value,allowlist:{users:users('allowlist')},open:{
        defaultCanExecuteCommands:f[k+'Commands'].checked,commandPermissionOverrides:users('open'),
        commandAllowlist:commands(f[k+'Exceptions'].value)}}
      settings.context[k]={enabled:f[k+'Enabled'].checked,fields:Object.keys(fieldLabels).filter(id=>f[k+id].checked),guidance:f[k+'Guidance'].value}
    }
    submit('configure',{settings})
  }
  dialog.showModal()
}
