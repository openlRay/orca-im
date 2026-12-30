import manifest from '../../im-wecom/orca-plugin.json' with {type:'json'}
import {randomUUID} from 'node:crypto'
import {wecomList,wecomTemplateCard,wecomMenuText,parseWecomMenu} from '../dsh/wecom-cards.mjs'
import {guardAssistantText} from '../dsh/assistant-text-guard.mjs'
import {models} from './preferences.js'
import {deliverFile} from '../channels/wecom/media.js'

const help=`/m 或 /menu 打开助手中心
/status 状态 · /version 版本
/new [标题] 新会话 · /sessions 列表
/session 序号、ID 或标题 · /prev · /next
/title [标题] · /drop 序号 移出列表
/history [1-5] 查看私聊记录
/models · /model 序号 [推理等级] 设置后续新会话
/reasonings · /reasoning 等级或 --default
/workspace · /preset 查看关联 Bot
/batch 开始批量输入 · /send 提交 · /cancel 取消
/steer 追加指令 · /file [文件名] 本人确认回传（仅企微）
/help 命令说明`
const locked='Orca 工作区、身份与权限由关联 Bot 决定，请在本机面板更换关联。'
export function cardCommand(cards,body){
  if(body.event?.eventtype!=='template_card_event')return
  const event=body.event.template_card_event ?? body.event
  const item=cards.get(event.task_id)
  if(!item || item.sender!==body.from.userid || Date.now()>=item.expires || !/^\d+$/.test(event.event_key))return
  const action=item.menu.entries[event.event_key]?.[1]
  cards.delete(event.task_id)
  if(action!=='select:choice')return action
  const values=event.selected_items?.selected_item ?? event.selected_items
  if(!Array.isArray(values))return
  const choice=values.find(v=>v.question_key==='choice')
  const selected=choice?.option_ids?.option_id ?? choice?.option_ids
  if(!Array.isArray(selected)||selected.length!==1||!/^\d+$/.test(selected[0]))return
  return item.menu.selectors[0].entries[selected[0]]?.[1]
}
export function sessions(route){
  return Object.entries(route.sessions || {}).filter(([,s])=>s.bot===route.orcaId)
}
const modelLabel=item=>[item?.model || '跟随 Bot 默认',item?.effort].filter(Boolean).join(' · ')
export async function command(text,{room,frame,ws,profile,route,run,call,saveRoute,verify,root,group,owner}){
  const [cmd,...words]=text.split(/\s+/)
  const arg=words.join(' ')
  const entries=sessions(route)
  const index=entries.findIndex(([id])=>id===route.session)
  const current=entries[index]?.[1]
  const menu=parseWecomMenu(text)
  if(menu){
    const list=menu.section==='models'?(await models(run)).map(m=>[m.label,'/model '+m.id]):
      entries.map(([id,s])=>[(id===route.session?'✓ ':'')+s.title,'/session '+id])
    const data=menu.section==='main'?{title:'🤖 助手中心',description:profile.orcaName,
      entries:[['新会话','/new'],['会话列表','/menu sessions'],['模型','/menu models'],['状态','/status'],['帮助','/help']]}:
      wecomList({title:menu.section==='models'?'新会话模型':'专属会话',section:menu.section,entries:list,page:menu.page})
    if(!ws.replyTemplateCard)return wecomMenuText(data)
    const id=randomUUID()
    if(room.cards.size>=20)room.cards.delete(room.cards.keys().next().value)
    room.cards.set(id,{menu:data,sender:frame.body.from.userid,expires:Date.now()+900000})
    try{
      const card=wecomTemplateCard(data,id)
      if(frame.body.event)await ws.updateTemplateCard(frame,card,[frame.body.from.userid])
      else await ws.replyTemplateCard(frame,card)
      return
    }catch{return wecomMenuText(data)}
  }
  switch(cmd.toLowerCase()){
    case '/help':return help
    case '/version':return 'IM for Orca '+manifest.version
    case '/status':return [profile.name+' · 在线',profile.orcaName,current?.title || '尚未创建会话',modelLabel(current),
      room.active?'处理中 '+room.active+' 条':'空闲'].join('\n')
    case '/workspace':case '/workspaces':case '/workspacelist':case '/ws':case '/wsl':
    case '/preset':case '/presets':case '/presetlist':case '/permission':case '/permissionlist':
      return profile.orcaName+' · '+locked
    case '/history':case '/peek':case '/tail':{
      if(group)return '历史记录仅在私聊中可用。'
      if(!route.session)return '暂无历史消息。'
      if(arg && !/^[1-5]$/.test(arg))return '用法 /history [1-5]'
      await verify()
      const page=await call('read','orca_session_id:'+route.session,'--limit','100')
      if(page.orcaSessionId!==route.session || page.kind!=='chat' || page.source!=='chat')throw Error()
      const lines=[]
      let tag
      for(const e of page.entries){
        if(e.role==='user')tag=null
        if(e.kind!=='message'||e.shortened||typeof e.text!=='string')continue
        if(e.role==='user' && /^\[bridge-[a-f0-9-]{36}\]/.test(e.text) && /(?:企微|IM )输入如下\n/.test(e.text)){
          tag=e.text.split(' ')[0]
          lines.push('我 · '+e.text.split(/(?:企微|IM )输入如下\n/).slice(1).join('').replace(/^<dsh_im_source>[\s\S]*?<\/dsh_im_source>\s*/,'').replace(/^<dsh_im_source_guidance>[\s\S]*?<\/dsh_im_source_guidance>\s*/,'').slice(0,300))
        }else if(tag && e.role==='assistant' && e.text.startsWith(tag)){
          lines.push('助手 · '+guardAssistantText(e.text.slice(tag.length).trim()).slice(0,300))
          tag=null
        }
      }
      return lines.slice(-Number(arg||3)).join('\n') || '暂无历史消息。'
    }
    case '/ls':case '/list':case '/sessions':case '/sessionlist':{
      const limit=Number(arg.match(/--limit (\d+)/)?.[1]||10)
      return entries.slice(0,limit).map(([id,s],i)=>(i+1)+'. '+s.title+(id===route.session?'（当前）':'')+' '+id).join('\n') || '暂无会话，发送 /new 创建。'
    }
    case '/drop':{
      const selected=entries[Number(arg)-1]
      if(!selected && arg!=='all' && arg!=='*')return '用法 /drop 编号或 all'
      if(selected?.[0]===route.session)return '请先切换到其他会话。'
      if(room.active)return '当前任务处理中，请完成后再操作。'
      const remaining={...route.sessions}
      for(const [id] of selected?[selected]:entries)if(id!==route.session)delete remaining[id]
      await saveRoute({...route,sessions:remaining},null,true)
      room.cards.clear()
      return '已移出本聊天列表，Orca 历史仍保留。'
    }
    case '/new':case '/reset':case '/session':case '/go':case '/next':case '/prev':case '/title':{
      if(room.active)return '当前任务处理中，请完成后再切换。'
      const op=cmd.toLowerCase()
      if(op==='/new'||op==='/reset'){
        await saveRoute(route,arg.slice(0,48)||'IM 会话 '+(entries.length+1))
      }else if(op==='/title'){
        if(!arg || !current)return current?.title || '暂无会话。'
        await verify()
        const numbered=arg.match(/^(\d+) (.+)$/)
        const pick=numbered?entries[Number(numbered[1])-1]:entries[index]
        if(!pick)return '未找到指定会话。'
        const title=(numbered?.[2] || arg).slice(0,48)
        const renamed=await run('chat','rename','--session',pick[0],'--name',title)
        if(!renamed.applied)throw Error()
        await saveRoute({...route,sessions:{...route.sessions,[pick[0]]:{...pick[1],title}}},null,true)
        return '已重命名 · '+title
      }else{
        const matches=entries.filter(([id,s])=>id===arg || s.title.includes(arg))
        const target=op==='/next'?entries[index+1]:op==='/prev'?entries[index-1]:
          /^\d+$/.test(arg)?entries[Number(arg)-1]:arg && matches.length===1?matches[0]:null
        if(!target)return '没有唯一匹配的会话，请发 /sessions 查看。'
        await saveRoute({...route,session:target[0]})
      }
      return '当前会话 · '+route.sessions[route.session].title
    }
    case '/models':case '/model':case '/reasonings':case '/reasoninglist':case '/reasoning':{
      const items=await models(run)
      const prefs={...profile.preferences,...route.choice}
      const op=cmd.toLowerCase()
      if(op==='/models')return items.map((m,i)=>(i+1)+'. '+m.id).join('\n')
      const selected=items.find(m=>m.id===prefs.model) || items[0]
      if(op==='/reasonings' || op==='/reasoninglist')return selected.efforts.map((e,i)=>(i+1)+'. '+e).join('\n')
      if(!arg)return '当前会话 · '+modelLabel(current)+'\n新会话 · '+modelLabel(prefs)
      const item=op==='/model'?items.find((m,i)=>m.id===words[0] || String(i+1)===words[0]):selected
      const value=op==='/model'?words[1]:words[0]
      const effort=!value||value==='--default'?'':item?.efforts.find((e,i)=>e===value||String(i+1)===value)
      const reset=op==='/model' && arg==='--default'
      if(!reset && (!item || effort===undefined))return '模型或推理等级不可用，请查看 /models 和 /reasonings。'
      const choice={model:reset?'':item.id,effort}
      await saveRoute({...route,choice},null,true)
      return '已设置 '+modelLabel(choice)+'，发送 /new 后生效。'
    }
    case '/file':
      if(profile.channel && profile.channel!=='wecom')return '文件回传仅支持企业微信。'
      if(!owner)return '仅本人专属私聊可回传文件。'
      await verify()
      return deliverFile(ws,frame,root,route.session,arg)
    case '/stop':case '/compact':case '/clear':case '/fork':
      return '本机 Orca CLI 未提供此操作，请在 Orca 内操作。'
    default:return '未知命令，发送 /help 查看支持的命令。'
  }
}
