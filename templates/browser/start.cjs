// SPDX-License-Identifier: AGPL-3.0-only
/** Official Playwright owns Chromium and CDP; http-proxy owns HTTP/WebSocket forwarding.
 * The adapter adds a short-lived capability and rewrites discovery through the exposed prefix.
 * Each engine starts on its first use, so a sandbox that only drives one never runs the other.
 * A capability that names Lightpanda reaches its CDP server, on a private Unix socket;
 * Lightpanda renders no pixels, so its relay refuses the CDP methods that return them, naming
 * the engine. `browser.sock`, in the same private directory, starts Chromium for screenshot.cjs.
 * It is not a CDP implementation: both engines answer CDP themselves. */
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
const lightpandaPath=process.env.HERMITBOX_LIGHTPANDA
const lightpandaSocket=join(root,'lightpanda.sock')
const controlSocket=join(root,'browser.sock')
// JSON-RPC 2.0 reserves -32000 to -32099 for server errors; Chromium answers CDP refusals so.
const CDP_SERVER_ERROR=-32000
const PIXEL_METHODS=new Set(['Page.captureScreenshot','Page.printToPDF','Page.startScreencast','HeadlessExperimental.beginFrame'])
const LIGHTPANDA_READY_MS=10_000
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
function lightpandaVersion(){
  return new Promise((resolve,reject)=>{
    const request=http.get({socketPath:lightpandaSocket,path:'/json/version'},(response)=>{
      let body='';response.setEncoding('utf8')
      response.on('data',(chunk)=>{body+=chunk})
      response.on('end',()=>{try{resolve(JSON.parse(body))}catch(error){reject(error)}})
    })
    request.on('error',reject)
  })
}
let lightpanda
/** Starts Lightpanda once, on a socket only this sandbox's user reaches, without telemetry. */
function startLightpanda(){
  if(lightpanda)return lightpanda
  const child=spawn(lightpandaPath,['serve','--unix-socket',lightpandaSocket,'--log-level','warn'],{
    env:{...process.env,LIGHTPANDA_DISABLE_TELEMETRY:'true',LIGHTPANDA_DISABLE_CORE_DUMP:'1'},
    stdio:['ignore','inherit','inherit'],
  })
  const started=(async()=>{
    const deadline=Date.now()+LIGHTPANDA_READY_MS
    for(;;){
      if(child.exitCode!==null)throw new Error('Lightpanda exited')
      try{return await lightpandaVersion()}catch{}
      if(Date.now()>deadline)throw new Error('Lightpanda did not start')
      await new Promise((resolve)=>setTimeout(resolve,50))
    }
  })()
  lightpanda={child,started}
  child.on('exit',()=>{if(lightpanda?.child===child)lightpanda=undefined})
  started.catch(()=>{child.kill();if(lightpanda?.child===child)lightpanda=undefined})
  return lightpanda
}
function refusal(message){
  return {code:CDP_SERVER_ERROR,message:`The lightpanda browser engine renders no pixels, so ${message} is refused; open the browser with the chromium engine`}
}
/** Relays one CDP connection to Lightpanda, answering pixel methods itself. */
function relayLightpanda(client,path){
  const upstream=new WebSocket(`ws+unix://${lightpandaSocket}:${path}`,{perMessageDeflate:false,maxPayload:0})
  const pending=[]
  upstream.on('open',()=>{for(const message of pending.splice(0))upstream.send(message)})
  client.on('message',(data,binary)=>{
    if(!binary){
      let message
      try{message=JSON.parse(data.toString('utf8'))}catch{}
      if(message&&PIXEL_METHODS.has(message.method)){
        const answer={id:message.id,error:refusal(message.method)}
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
    const light=policy.engine==='lightpanda'
    if(request.url.split('?')[0].replace(/\/$/,'')==='/json/version'){
      try{
        const version=light?(await startLightpanda().started,await lightpandaVersion()):(await startChromium(),await (await fetch(`http://127.0.0.1:${cdp}/json/version`)).json())
        response.setHeader('content-type','application/json');response.end(JSON.stringify(rewrite(version,policy)))
      }catch{response.writeHead(HTTP_STATUS_BAD_GATEWAY);response.end()}
    }else if(light){
      try{await startLightpanda().started}catch{response.writeHead(HTTP_STATUS_BAD_GATEWAY);response.end();return}
      proxy.web(request,response,{target:{socketPath:lightpandaSocket}})
    }else{await startChromium();proxy.web(request,response)}
  })
  server.on('upgrade',async(request,socket,head)=>{
    const policy=access(request)
    if(!policy){socket.destroy();return}
    if(policy.engine!=='lightpanda'){await startChromium();proxy.ws(request,socket,head);return}
    try{await startLightpanda().started}catch{socket.destroy();return}
    const path=request.url
    sockets.handleUpgrade(request,socket,head,(client)=>relayLightpanda(client,path))
  })
  server.listen(publicPort,'127.0.0.1')
  const control=http.createServer(async(request,response)=>{
    if(request.method!=='POST'||request.url!=='/chromium'){response.writeHead(HTTP_STATUS_NOT_FOUND);response.end();return}
    await startChromium();response.writeHead(HTTP_STATUS_NO_CONTENT);response.end()
  })
  control.listen(controlSocket)
  const stop=async()=>{stopping=true;server.close();control.close();proxy.close();lightpanda?.child.kill();await (await chromiumStarted)?.close();process.exit(0)}
  process.on('SIGTERM',stop);process.on('SIGINT',stop)
}
main().catch(()=>{console.error('The browser adapter failed to start');process.exit(1)})
