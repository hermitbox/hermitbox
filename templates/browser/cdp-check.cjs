// SPDX-License-Identifier: AGPL-3.0-only
/** Exercise the exposed endpoint with the real Playwright CDP client, without logging its URL.
 * `cdp-check.cjs <cdp-url> [lightpanda <page-url> <title>]`: Lightpanda loads the page over HTTP
 * and must refuse a screenshot, naming its engine. */
const {chromium}=require('playwright-core')
const [address,engine,pageUrl,title]=process.argv.slice(2)
;(async()=>{
  const browser=await chromium.connectOverCDP(address)
  try{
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
