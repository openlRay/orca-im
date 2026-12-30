export function required(value){
  if(typeof value!=='string' || !value.trim())throw Error()
  return value.trim()
}

export function qrInfo(value,domains,seconds,interval){
  const url=new URL(value)
  if(url.protocol!=='https:' || url.port || url.username || url.password ||
    !domains.some(d=>url.hostname===d || url.hostname.endsWith('.'+d)))throw Error()
  if(!Number.isFinite(seconds) || seconds<=0 || !Number.isFinite(interval) || interval<=0)throw Error()
  return {verificationUrl:url.href,expiresAt:Date.now()+seconds*1000,pollIntervalMs:interval*1000}
}

export async function post(url,body,signal){
  const response=await fetch(url,{method:'POST',redirect:'error',body:JSON.stringify(body),
    headers:{accept:'application/json','content-type':'application/json'},
    signal:AbortSignal.any([signal,AbortSignal.timeout(10000)])})
  if(!response.ok)throw Error()
  return response.json()
}
