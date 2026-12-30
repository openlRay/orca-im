import {randomUUID} from 'node:crypto'

function uncertain(error){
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

function feishuCard(content,finish){
  return {schema:'2.0',config:{update_multi:true},
    header:{title:{tag:'plain_text',content:finish?'IM for Orca':'IM for Orca · 处理中'},template:finish?'green':'blue'},
    body:{elements:[{tag:'markdown',content}]}}
}

export async function startFeishuCard(bot,messageId,text){
  const api=bot.rawClient.im.v1.message
  const result=await api.reply({path:{message_id:messageId},
    data:{msg_type:'interactive',content:JSON.stringify(feishuCard(text,false))}})
  const id=result.data?.message_id
  if(result.code!==0 || !id)throw Error()
  return async(content,finish)=>{
    const response=await api.patch({path:{message_id:id},data:{content:JSON.stringify(feishuCard(content,finish))}})
    if(response.code!==0)throw Error()
  }
}

// 沿用 dsh-im 5.16.2 的钉钉共享 AI Card 模板及消息字段。
export async function startDingCard(request,robotCode,group,id,text){
  const outTrackId='orca_'+randomUUID()
  const cardData=(msgContent,flowStatus)=>({cardParamMap:{
    flowStatus,msgContent,staticMsgContent:'',sys_full_json_obj:JSON.stringify({order:['msgContent']}),
    config:JSON.stringify({autoLayout:true})
  }})
  async function card(path,body,method='PUT'){
    const data=await request('card/'+path,{outTrackId,...body},method)
    const rows=data.result?.deliverResults
    if(data.success===false || data.result===false || Number(data.code ?? 0)!==0 || Number(data.errcode ?? 0)!==0 ||
      (rows!==undefined && (!Array.isArray(rows) || !rows.length || rows.some(r=>r.success!==true))) ||
      !(data.success===true || data.result===true || rows?.length))throw Error()
  }
  const target=group?{
    openSpaceId:'dtv1.card//IM_GROUP.'+id,imGroupOpenDeliverModel:{robotCode}
  }:{
    openSpaceId:'dtv1.card//IM_ROBOT.'+id,
    imRobotOpenDeliverModel:{spaceType:'IM_ROBOT',robotCode,extension:{dynamicSummary:'true'}}
  }
  await card('instances/createAndDeliver',{...target,userIdType:1,callbackType:'STREAM',
    cardTemplateId:'02fcf2f4-5e02-4a85-b672-46d1f715543e.schema',cardData:cardData(text,'2')},'POST')
  const stream=(content,isFinalize)=>card('streaming',{
    guid:randomUUID(),key:'msgContent',content,isFull:true,isFinalize,isError:false
  })
  await stream(text,false).catch(()=>{})
  return async(content,finish)=>{
    if(!finish)return stream(content,false)
    // 流关闭和完成状态都携带全文，任一写入成功都无需重复发文字。
    let streamError
    try{await stream(content,true)}catch(error){streamError=error}
    try{
      await card('instances',{cardData:cardData(content,'3'),cardUpdateOptions:{updateCardDataByKey:true}})
    }catch(error){
      if(streamError)throw uncertain(streamError)?streamError:error
    }
  }
}
