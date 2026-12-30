import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
import {homedir} from 'node:os'
import {join} from 'node:path'
import {setTimeout as sleep} from 'node:timers/promises'
import {decodeAttributedBodyText} from '../dsh/attributed-body.mjs'

const run=promisify(execFile)
const prefix='🤖 IM for Orca\n'
const script=`on run argv
  tell application "Messages"
    set accountRef to first service whose service type = iMessage
    set recipient to buddy (item 1 of argv) of accountRef
    send (item 2 of argv) to recipient
  end tell
end run`

export function imessage(profile,{signal,ready,incoming},exec=run){
  const options={signal,timeout:15000,maxBuffer:4*1024*1024}
  async function query(sql){
    const result=await exec('/usr/bin/sqlite3',['-readonly','-json',join(homedir(),'Library/Messages/chat.db'),sql],options)
    return JSON.parse(result.stdout.trim() || '[]')
  }
  async function send(address,text){
    if(!/^(?:\+?\d{5,20}|[\w.+-]+@[\w.-]+)$/.test(address))throw Error()
    await exec('/usr/bin/osascript',['-e',script,'--',address,prefix+text],options)
  }
  async function connect(){
    const [row]=await query('SELECT COALESCE(MAX(ROWID),0) AS cursor FROM message')
    let cursor=row.cursor
    await exec('/usr/bin/osascript',['-e','tell application "Messages" to get id of first service whose service type = iMessage'],options)
    ready()
    while(!signal.aborted){
      await sleep(2500,undefined,{signal})
      if(!Number.isSafeInteger(cursor))throw Error()
      const rows=await query(`SELECT m.ROWID AS cursor,m.guid,m.text,h.id AS sender,
        CASE WHEN NOT length(coalesce(m.text,'')) AND length(m.attributedBody)<65536 THEN hex(m.attributedBody) END AS encoded
        FROM message m JOIN chat_message_join j ON j.message_id=m.ROWID
        JOIN chat c ON c.ROWID=j.chat_id JOIN handle h ON h.ROWID=m.handle_id
        WHERE m.ROWID>${cursor} AND m.is_from_me=0 AND m.service='iMessage'
        AND c.style=45 AND c.service_name='iMessage' AND m.associated_message_type=0
        AND m.cache_has_attachments=0 AND coalesce(m.thread_originator_guid,'')=''
        ORDER BY m.ROWID LIMIT 20`)
      for(const m of rows){
        cursor=m.cursor
        const text=m.text || decodeAttributedBodyText(m.encoded)
        if(!text || text.startsWith(prefix))continue
        incoming(m.guid,m.sender,null,text,reply=>send(m.sender,reply))
      }
    }
  }
  return {connect,send}
}
