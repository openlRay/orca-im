import {setTimeout as sleep} from 'node:timers/promises'

export async function api(url,headers,body,signal,timeout=15000,method=body?'POST':'GET'){
  const deadline=AbortSignal.timeout(timeout)
  const response=await fetch(url,{method,redirect:'error',
    headers:{'content-type':'application/json',...headers},body:JSON.stringify(body),
    signal:signal?AbortSignal.any([signal,deadline]):deadline})
  if(!response.ok)throw Object.assign(Error(),{status:response.status,auth:[401,403].includes(response.status)})
  return response.json()
}

// Socket Mode 与 Gateway 共享重连生命周期，每次只允许当前连接投递事件。
export async function gateway({signal,offline},url,session){
  let delay=1000
  while(!signal.aborted){
    try{
      const endpoint=await url()
      signal.throwIfAborted()
      await new Promise((resolve,reject)=>{
        const socket=new WebSocket(endpoint)
        const close=()=>socket.close()
        const send=packet=>socket.send(JSON.stringify(packet))
        const {handle,cleanup,ended}=session(send,close)
        signal.addEventListener('abort',close,{once:true})
        socket.onmessage=e=>{
          if(signal.aborted || socket.readyState!==1)return
          try{handle(JSON.parse(e.data));delay=1000}catch{close()}
        }
        socket.onerror=close
        socket.onclose=e=>{
          signal.removeEventListener('abort',close)
          cleanup?.()
          if(ended?.(e.code))reject(Object.assign(Error(),{auth:true}))
          else resolve()
        }
      })
    }catch(error){
      if(error.auth || error.status===400)throw error
    }
    if(signal.aborted)return
    offline()
    await sleep(delay,undefined,{signal})
    delay=Math.min(delay*2,30000)
  }
}
