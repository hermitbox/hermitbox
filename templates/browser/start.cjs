// SPDX-License-Identifier: AGPL-3.0-only
/** Official Playwright owns Chromium and CDP; http-proxy owns HTTP/WebSocket forwarding.
 * The adapter adds a short-lived capability and rewrites discovery through the exposed prefix.
 * Each engine starts on its first use, so a sandbox that drives one never runs the others.
 * A capability that names Lightpanda or Kitesurf reaches that engine's own CDP server, which the
 * adapter starts: Lightpanda on a private Unix socket, Kitesurf's workerd on a loopback port.
 * Their relay answers the CDP methods an engine can't serve with an error naming it: Lightpanda
 * renders no pixels, Kitesurf has no screencast or readable PDF. `browser.sock`, in the same private directory,
 * starts Chromium or Kitesurf for screenshot.cjs. It is not a CDP implementation: every engine
 * answers CDP itself. */
const { chromium } = require('playwright-core')
const http = require('node:http')
const {HTTP_STATUS_BAD_GATEWAY,HTTP_STATUS_FORBIDDEN,HTTP_STATUS_NOT_FOUND,HTTP_STATUS_NO_CONTENT}=require('node:http2').constants
const { readFileSync } = require('node:fs')
const { timingSafeEqual } = require('node:crypto')
const { spawn } = require('node:child_process')
const httpProxy = require('http-proxy')
const { WebSocket, WebSocketServer } = require('ws')
const { join } = require('node:path')
const sandboxed=require('./sandbox.cjs')
const root=process.env.HERMITBOX_TOOL_DIRECTORY
const cdp=Number(process.env.HERMITBOX_CDP_PORT)
const publicPort=Number(process.env.HERMITBOX_BROWSER_PORT)
const kitesurfPort=Number(process.env.HERMITBOX_KITESURF_PORT)
const lightpandaSocket=join(root,'lightpanda.sock')
const controlSocket=join(root,'browser.sock')
// JSON-RPC 2.0 reserves -32000 to -32099 for server errors; Chromium answers CDP refusals so.
const CDP_SERVER_ERROR=-32000
const ENGINE_READY_MS=30_000
/** The engines this adapter starts itself: how, where their CDP answers, and what they refuse. */
const ENGINES={
  lightpanda:{
    argv:[process.env.HERMITBOX_LIGHTPANDA,'serve','--unix-socket',lightpandaSocket,'--log-level','warn'],
    env:{LIGHTPANDA_DISABLE_TELEMETRY:'true',LIGHTPANDA_DISABLE_CORE_DUMP:'1'},
    request:{socketPath:lightpandaSocket},
    target:{socketPath:lightpandaSocket},
    socket:(path)=>`ws+unix://${lightpandaSocket}:${path}`,
    refused:new Set(['Page.captureScreenshot','Page.printToPDF','Page.startScreencast','HeadlessExperimental.beginFrame']),
    reason:'renders no pixels',
    use:'the chromium or kitesurf engine',
  },
  kitesurf:{
    // Upstream's entrypoint, with its defaults from env.sh, on loopback instead of every address.
    argv:['/bin/sh','-c','. /opt/kitesurf/env.sh && exec "$0" serve --experimental --socket-addr "http=127.0.0.1:$1" /opt/kitesurf/config.capnp',process.env.HERMITBOX_KITESURF,String(kitesurfPort)],
    env:{},
    request:{host:'127.0.0.1',port:kitesurfPort},
    target:`http://127.0.0.1:${kitesurfPort}`,
    socket:(path)=>`ws://127.0.0.1:${kitesurfPort}${path}`,
    refused:new Set(['Page.startScreencast','Page.printToPDF']),
    reason:'has no screencast and returns no PDF a CDP client can read',
    use:'the chromium engine',
  },
}
function access(request){
  try{
    const url=new URL(request.url,'http://localhost'),token=url.searchParams.get('token')??''
    const policy=JSON.parse(readFileSync(join(root,'browser-access.json'),'utf8'))
    const a=Buffer.from(token),b=Buffer.from(policy.token)
    if(policy.expiresAt*1000<=Date.now()||a.length!==b.length||!timingSafeEqual(a,b))return
    url.searchParams.delete('token')
    request.url=url.pathname+url.search
    return policy
  }catch{return}
}
function engineVersion(name){
  return new Promise((resolve,reject)=>{
    const request=http.get({...ENGINES[name].request,path:'/json/version'},(response)=>{
      let body='';response.setEncoding('utf8')
      response.on('data',(chunk)=>{body+=chunk})
      response.on('end',()=>{try{resolve(JSON.parse(body))}catch(error){reject(error)}})
    })
    request.on('error',reject)
  })
}
const running={}
/** Starts an engine once, reachable only inside this sandbox, and waits until its CDP answers. */
function startEngine(name){
  if(running[name])return running[name]
  const [command,...args]=ENGINES[name].argv
  const child=spawn(command,args,{env:{...process.env,...ENGINES[name].env},stdio:['ignore','inherit','inherit']})
  const started=(async()=>{
    const deadline=Date.now()+ENGINE_READY_MS
    for(;;){
      if(child.exitCode!==null)throw new Error(`${name} exited`)
      try{return await engineVersion(name)}catch{}
      if(Date.now()>deadline)throw new Error(`${name} did not start`)
      await new Promise((resolve)=>setTimeout(resolve,50))
    }
  })()
  const engine={child,started}
  running[name]=engine
  child.on('exit',()=>{if(running[name]===engine)delete running[name]})
  started.catch(()=>{child.kill();if(running[name]===engine)delete running[name]})
  return engine
}
function refusal(name,method){
  const engine=ENGINES[name]
  return {code:CDP_SERVER_ERROR,message:`The ${name} browser engine ${engine.reason}, so ${method} is refused; open the browser with ${engine.use}`}
}
/** Relays one CDP connection to an engine, answering the methods it refuses itself. */
function relay(name,client,path){
  const upstream=new WebSocket(ENGINES[name].socket(path),{perMessageDeflate:false,maxPayload:0})
  const pending=[]
  upstream.on('open',()=>{for(const message of pending.splice(0))upstream.send(message)})
  client.on('message',(data,binary)=>{
    if(!binary){
      let message
      try{message=JSON.parse(data.toString('utf8'))}catch{}
      if(message&&ENGINES[name].refused.has(message.method)){
        const answer={id:message.id,error:refusal(name,message.method)}
        if(message.sessionId!==undefined)answer.sessionId=message.sessionId
        client.send(JSON.stringify(answer))
        return
      }
    }
    const message=binary?data:data.toString('utf8')
    if(upstream.readyState===WebSocket.OPEN)upstream.send(message)
    else pending.push(message)
  })
  upstream.on('message',(data,binary)=>client.send(binary?data:data.toString('utf8')))
  const close=()=>{client.terminate();upstream.terminate()}
  client.on('close',close);client.on('error',close)
  upstream.on('close',close);upstream.on('error',close)
}
/** The debugger's path; ws's Unix-socket form ends its socket path at the last colon. */
function debuggerPath(address){
  const url=new URL(address)
  return url.protocol==='ws+unix:'?url.pathname.slice(url.pathname.lastIndexOf(':')+1)||'/':url.pathname
}
/** A copy of the discovery answer whose debugger URL goes through the exposed prefix. */
function rewrite(version,policy){
  const external=new URL(policy.url)
  external.protocol=external.protocol==='https:'?'wss:':'ws:'
  external.pathname=external.pathname.replace(/\/$/,'')+debuggerPath(version.webSocketDebuggerUrl)
  external.search=new URLSearchParams({token:policy.token}).toString()
  return {...version,webSocketDebuggerUrl:external.toString()}
}
// Read at boot: the agent writes this policy before it issues any access, which replaces it.
const chromiumSandbox=sandboxed(root)
let stopping=false
let chromiumStarted
/** Launches Chromium once; a launch that fails ends the adapter, as a failed boot did. */
function startChromium(){
  chromiumStarted??=chromium.launchPersistentContext(join(root,'chromium'),{headless:true,chromiumSandbox,args:[`--remote-debugging-port=${cdp}`,'--remote-debugging-address=127.0.0.1'],viewport:{width:1280,height:720}})
    .then((browser)=>{browser.on('close',()=>{if(!stopping)process.exit(1)});return browser},()=>{console.error('Chromium failed to start; check the reported browser-sandbox policy and host requirements');process.exit(1)})
  return chromiumStarted
}
async function main(){
  const proxy=httpProxy.createProxyServer({target:`http://127.0.0.1:${cdp}`,ws:true,changeOrigin:true,followRedirects:false})
  proxy.on('error',(_error,_request,response)=>{if(response.writeHead)response.writeHead(HTTP_STATUS_BAD_GATEWAY);response.end()})
  const sockets=new WebSocketServer({noServer:true,perMessageDeflate:false,maxPayload:0})
  const server=http.createServer(async(request,response)=>{
    const policy=access(request)
    if(!policy){response.writeHead(HTTP_STATUS_FORBIDDEN);response.end();return}
    response.setHeader('cache-control','no-store')
    const name=Object.hasOwn(ENGINES,policy.engine)?policy.engine:undefined
    if(request.url.split('?')[0].replace(/\/$/,'')==='/json/version'){
      try{
        // Fresh discovery each time, rewritten as a copy.
        const version=name?(await startEngine(name).started,await engineVersion(name)):(await startChromium(),await (await fetch(`http://127.0.0.1:${cdp}/json/version`)).json())
        response.setHeader('content-type','application/json');response.end(JSON.stringify(rewrite(version,policy)))
      }catch{response.writeHead(HTTP_STATUS_BAD_GATEWAY);response.end()}
    }else if(name){
      try{await startEngine(name).started}catch{response.writeHead(HTTP_STATUS_BAD_GATEWAY);response.end();return}
      proxy.web(request,response,{target:ENGINES[name].target})
    }else{await startChromium();proxy.web(request,response)}
  })
  server.on('upgrade',async(request,socket,head)=>{
    const policy=access(request)
    if(!policy){socket.destroy();return}
    const name=Object.hasOwn(ENGINES,policy.engine)?policy.engine:undefined
    if(!name){await startChromium();proxy.ws(request,socket,head);return}
    try{await startEngine(name).started}catch{socket.destroy();return}
    const path=request.url
    sockets.handleUpgrade(request,socket,head,(client)=>relay(name,client,path))
  })
  server.listen(publicPort,'127.0.0.1')
  // screenshot.cjs asks for the engine it drives: POST /chromium or POST /kitesurf.
  const control=http.createServer(async(request,response)=>{
    if(request.method!=='POST'||!['/chromium','/kitesurf'].includes(request.url)){response.writeHead(HTTP_STATUS_NOT_FOUND);response.end();return}
    try{
      if(request.url==='/chromium')await startChromium()
      else await startEngine('kitesurf').started
      response.writeHead(HTTP_STATUS_NO_CONTENT)
    }catch{response.writeHead(HTTP_STATUS_BAD_GATEWAY)}
    response.end()
  })
  control.listen(controlSocket)
  const stop=async()=>{stopping=true;server.close();control.close();proxy.close();for(const engine of Object.values(running))engine.child.kill();await (await chromiumStarted)?.close();process.exit(0)}
  process.on('SIGTERM',stop);process.on('SIGINT',stop)
}
main().catch(()=>{console.error('The browser adapter failed to start');process.exit(1)})
