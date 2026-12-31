// Run this optional agent on the target host, not on the load generator.
import {cpus,freemem,totalmem} from 'node:os'
import {statfsSync} from 'node:fs'
import {setTimeout as wait} from 'node:timers/promises'
const {SMS_LAB_ENDPOINT:base,SMS_LAB_AGENT_TOKEN:key,SMS_LAB_CHANNEL:channel,SMS_LAB_VOLUME:volume}=process.env
if(!base||!key||!channel)throw Error('需要 SMS_LAB_ENDPOINT、SMS_LAB_AGENT_TOKEN 和 SMS_LAB_CHANNEL')
const endpoint=new URL('/api/studio/metrics',base)
if(endpoint.protocol!=='https:'&&!(endpoint.protocol==='http:'&&['localhost','127.0.0.1','[::1]'].includes(endpoint.hostname)))throw Error('远程资源上报需使用 HTTPS')
function ticks(){return cpus().reduce(([total,idle],c)=>[total+Object.values(c.times).reduce((n,m)=>n+m,0),idle+c.times.idle],[0,0])}
function percent(used,total){return Math.max(0,Math.min(100,Math.round(used/total*1000)/10))}
let prev=ticks()
for(;;){
 await wait(5000)
 const now=ticks(),elapsed=now[0]-prev[0],idle=now[1]-prev[1]
 prev=now
 if(elapsed<=0)continue
 try{
 const disk=statfsSync(volume||process.cwd())
 if(!disk.blocks)throw Error()
 const data={channel,cpu:percent(elapsed-idle,elapsed),memory:percent(totalmem()-freemem(),totalmem()),disk:percent(disk.blocks-disk.bavail,disk.blocks)}
 const response=await fetch(endpoint,{method:'POST',redirect:'error',signal:AbortSignal.timeout(4000),headers:{authorization:'Bearer '+key,'content-type':'application/json'},body:JSON.stringify(data)})
 await response.body?.cancel()
 if(response.status===401||response.status===403){console.error('采集口令或通道授权无效');process.exitCode=1;break}
 if(!response.ok)throw Error()
 console.log(new Date().toISOString(),data)
 }catch{console.error('采集或上报失败，将在下个采样周期重试')}
}