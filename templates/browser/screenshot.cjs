// SPDX-License-Identifier: AGPL-3.0-only
/** Screenshots delegate navigation, rendering and PNG encoding to official Playwright, on
 * Chromium or Kitesurf (`screenshot.cjs <url> <png> [engine]`). Engines start on first use, so
 * this asks start.cjs for its engine on the tool directory's private socket. */
const {chromium}=require('playwright-core')
const http=require('node:http')
const {join}=require('node:path')
const engine=process.argv[4]==='kitesurf'?'kitesurf':'chromium'
const port=engine==='kitesurf'?process.env.HERMITBOX_KITESURF_PORT:process.env.HERMITBOX_CDP_PORT
function engineStarted(){
  return new Promise((resolve,reject)=>{
    const request=http.request({socketPath:join(process.env.HERMITBOX_TOOL_DIRECTORY,'browser.sock'),path:`/${engine}`,method:'POST'},(response)=>{
      response.resume()
      response.on('end',()=>response.statusCode<300?resolve():reject(new Error(`${engine} did not start`)))
    })
    request.on('error',reject)
    request.end()
  })
}
;(async()=>{
  await engineStarted()
  const browser=await chromium.connectOverCDP(`http://127.0.0.1:${port}`)
  try{
    const context=browser.contexts()[0]??await browser.newContext()
    const page=await context.newPage()
    try{await page.goto(process.argv[2],{waitUntil:'load'});await page.screenshot({path:process.argv[3],type:'png'})}
    finally{await page.close()}
  }finally{await browser.close()}
})().catch(()=>{console.error('Browser screenshot failed');process.exit(1)})
