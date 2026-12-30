export function uncertain(error){
  const status=error?.response?.status ?? error?.status
  return error?.name==='TimeoutError' || status>=500 || error?.name==='TypeError' ||
    (error?.isAxiosError && !error.response)
}

// 同一条消息的进度与最终回复按顺序写，避免迟到的进度覆盖答案。
export function progressReply(start,reply,signal){
  let update,started=false,closed=false
  let writes=Promise.resolve()
  return (text,finish)=>{
    if(closed)return writes
    closed=finish
    writes=writes.then(async()=>{
      signal.throwIfAborted()
      if(!started && !finish){
        started=true
        try{update=await start(text)}catch{} // 渠道不支持卡片时，最终结果仍走原文字通道。
        return
      }
      if(update){
        const authorization=finish && text.startsWith('待授权：')
        try{
          await update(authorization?'请查看单独发送的授权请求。':text,finish)
          if(!authorization)return
        }catch(error){
          if(!finish)return
          if(!authorization && uncertain(error))throw error
        }
      }
      signal.throwIfAborted()
      if(finish)await reply(text)
    })
    return writes
  }
}
