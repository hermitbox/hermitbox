// SPDX-License-Identifier: AGPL-3.0-only
/** Exercise the exposed endpoint with the real Playwright CDP client, without logging its URL.
 * `cdp-check.cjs <cdp-url> [lightpanda|kitesurf <page-url> <title>]`: the engine loads the page
 * over HTTP. Lightpanda must refuse a screenshot; Kitesurf must return a PNG and refuse a screencast
 * and a PDF, each naming its engine. */
const {chromium}=require('playwright-core')
const {WebSocket}=require('ws')
/** Asks the browser endpoint for a screencast over its discovered WebSocket; resolves its error. */
async function screencast(address){
  const discovery=new URL(address)
  discovery.pathname=`${discovery.pathname.replace(/\/$/,'')}/json/version`
  const {webSocketDebuggerUrl}=await (await fetch(discovery)).json()
  const socket=new WebSocket(webSocketDebuggerUrl)
  await new Promise((resolve,reject)=>{socket.once('open',resolve);socket.once('error',reject)})
  try{
    socket.send(JSON.stringify({id:1,method:'Page.startScreencast',params:{format:'png'}}))
    for(;;){
      const message=JSON.parse(await new Promise((resolve)=>socket.once('message',(data)=>resolve(String(data)))))
      if(message.id===1)return message.error
    }
  }finally{socket.close()}
}
const [address,engine,pageUrl,title]=process.argv.slice(2)
;(async()=>{
  const browser=await chromium.connectOverCDP(address)
  try{
    if(engine==='kitesurf'){
      const context=browser.contexts()[0]??await browser.newContext()
      const page=await context.newPage()
      await page.goto(pageUrl)
      if(await page.title()!==title)throw new Error('Kitesurf page failed')
      const png=await page.screenshot()
      if(png.length<100||png.subarray(1,4).toString()!=='PNG')throw new Error('Kitesurf screenshot was not a PNG')
      await page.close()
      // A raw CDP message: Playwright's newCDPSession trips on Kitesurf's repeated attach event.
      const refused=await screencast(address)
      if(!/kitesurf browser engine has no screencast/.test(String(refused?.message)))throw new Error('Kitesurf screencast was not refused')
      const page2=await context.newPage()
      await page2.goto(pageUrl)
      const pdf=await page2.pdf().then(()=>undefined,(error)=>error)
      if(!/kitesurf browser engine has no screencast/.test(String(pdf?.message)))throw new Error('Kitesurf PDF was not refused')
      await page2.close()
      return
    }
    if(engine==='lightpanda'){
      const context=browser.contexts()[0]??await browser.newContext()
      const page=await context.newPage()
      await page.goto(pageUrl)
      if(await page.title()!==title)throw new Error('Lightpanda page failed')
      const refused=await page.screenshot().then(()=>undefined,(error)=>error)
      if(!/lightpanda browser engine renders no pixels/.test(String(refused?.message)))throw new Error('Lightpanda screenshot was not refused')
      await page.close()
      return
    }
    const page=await browser.contexts()[0].newPage();await page.goto('data:text/html,<title>cdp-ok</title>');if(await page.title()!=='cdp-ok')throw new Error('CDP page failed');await page.close()
  }
  finally{await browser.close()}
})().catch((error)=>{console.error(`Exposed CDP connection failed: ${error?.message?.split('\n')[0]?.replace(/token=[^&\s]+/g,'token=…')}`);process.exit(1)})
