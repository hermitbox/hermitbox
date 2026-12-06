// SPDX-License-Identifier: AGPL-3.0-only
/** Screenshots delegate navigation, rendering and PNG encoding to official Playwright. Chromium
 * starts on first use, so this asks start.cjs for it on the tool directory's private socket. */
const {chromium}=require('playwright-core')
const http=require('node:http')
const {join}=require('node:path')
function chromiumStarted(){
  return new Promise((resolve,reject)=>{
    const request=http.request({socketPath:join(process.env.HERMITBOX_TOOL_DIRECTORY,'browser.sock'),path:'/chromium',method:'POST'},(response)=>{
      response.resume()
      response.on('end',()=>response.statusCode<300?resolve():reject(new Error('Chromium did not start')))
    })
    request.on('error',reject)
    request.end()
  })
}
;(async()=>{
  await chromiumStarted()
  const browser=await chromium.connectOverCDP(`http://127.0.0.1:${process.env.HERMITBOX_CDP_PORT}`)
  try{
    const page=await browser.contexts()[0].newPage()
    try{await page.goto(process.argv[2],{waitUntil:'load'});await page.screenshot({path:process.argv[3],type:'png'})}
    finally{await page.close()}
  }finally{await browser.close()}
})().catch(()=>{console.error('Browser screenshot failed');process.exit(1)})
