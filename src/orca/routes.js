import {names} from '../channels/index.js'
import {validTarget} from './bridge.js'

export function routes(run) {
  async function list() {
    const {bots} = await run('bot','list')
    return Promise.all(bots.map(async ({id,name,paused,agent}) => {
      let chats = []
      if (!paused && agent==='codex') {
        try {
          const result = await run('bot','chats','--bot',id)
          if (result.bot===name) chats = result.chats.filter(c=>c.closed===false)
        } catch {}
      }
      return {id,name,paused,chats,disabled:!chats.length}
    }))
  }
  const owns = (bot,session) => bot.chats.some(c=>c.id===session && c.home===false && !c.homeOf)
  async function resolve(profile,id,createTitle) {
    const bots = await list()
    const bot = bots.find(b=>id ? b.id===id : owns(b,profile.session))
    if (!bot || bot.disabled) throw Error()
    const defaultTitle=(profile.channel?names[profile.channel]:'企微')+'专属私聊'
    const history = {...profile.history}
    if (profile.orcaId) history[profile.orcaId] = profile.session
    let session = id ? history[id] : profile.session
    const sessions = {...profile.sessions}
    if (profile.orcaId && profile.session && !sessions[profile.session]) {
      sessions[profile.session]={bot:profile.orcaId,title:defaultTitle}
    }
    if (createTitle || !session) {
      const home = bot.chats.find(c=>c.home && c.homeOf==='owner')
      if (!home) throw Error()
      const {places} = await run('agent','show','orca_session_id:'+home.id)
      const folder = places.find(p=>p.hostId==='local' && p.orcaSessionId===home.id)?.worktreeId
      if (!folder?.startsWith('folder:')) throw Error()
      const {model,effort}=profile.choice || profile.preferences || {}
      const args=model?['--model',model,...(effort?['--effort',effort]:[])]:[]
      const {outcome,worktreeId} = await run('agent','launch','--worktree',folder,'--agent','codex','--surface','chat',...args)
      session = outcome.sessionId
      if (worktreeId!==folder || outcome.kind!=='structured' || bot.chats.some(c=>c.id===session) ||
          !validTarget({...profile,session})) throw Error()
      await verify(bot.id,session)
      const title=createTitle || defaultTitle+' · '+profile.key.slice(0,6)
      await run('chat','rename','--session',session,'--name',title)
      sessions[session]={bot:bot.id,title,model,effort}
    } else if (!owns(bot,session)) throw Error()
    sessions[session] ||= {bot:bot.id,title:bot.chats.find(c=>c.id===session)?.title || defaultTitle}
    if (sessions[session].bot!==bot.id) throw Error()
    history[bot.id] = session
    return {...profile,session,sessions,history,orcaId:bot.id,orcaName:bot.name}
  }
  async function verify(id,session) {
    const {bots} = await run('bot','list')
    const bot = bots.find(b=>b.id===id && !b.paused && b.agent==='codex')
    if (!bot) throw Error()
    const target = await run('bot','chats','--bot',id)
    if (target.bot!==bot.name || !owns({chats:target.chats.filter(c=>c.closed===false)},session)) throw Error()
    return bot.name
  }
  return {list,resolve,verify}
}
