# SPDX-License-Identifier: Apache-2.0
"""Sync and async native handles preserve PNG bytes and keep private keys away from control."""
import asyncio,json,time,unittest
from http import HTTPStatus
import httpx
from hermitbox import Hermitbox, HermitboxError
from hermitbox.generated.tools import TOOL_DEFAULTS
PNG=b'\x89PNG\r\n\x1a\n'
class Peer:
    def __init__(self):self.calls=[];self.ssh_transport=True;self.engines=['chromium','lightpanda']
    def handle(self,request):
        path=request.url.path;self.calls.append((path,request.headers.get('authorization'),request.content))
        if path.endswith('/token'):value={'url':'http://agent.test','token':'scoped','expiresAt':time.time()+300,'epoch':1}
        elif path.endswith('/health'):value={'toolsVersion':TOOL_DEFAULTS['version'],'browserEngines':self.engines}
        elif path.endswith('/screenshot'):return httpx.Response(HTTPStatus.OK,content=PNG,headers={'content-type':'image/png'})
        elif path=='/_hermitbox/ssh':value={'id':'a','key':'PRIVATE-ONCE','hostKey':'ecdsa-sha2-nistp384 public','port':1234,'slot':2,'user':'hermitbox','expiresAt':123,'running':True,'webSocket':True}
        elif path=='/v1/sandboxes/one/ssh':
            value={'revoked':True} if request.method=='DELETE' else {'id':'a','host':'one.test','port':22000,'transport':'tcp','user':'hermitbox','hostKey':'ecdsa-sha2-nistp384 public','expiresAt':123}
            if not self.ssh_transport:value.pop('transport',None)
        elif path=='/_hermitbox/mounts':value={'mounts':[{'bucket':'s3://test','path':'/mnt/data','state':'mounted','backend':'rclone','readOnly':False}]}
        elif path.startswith('/_hermitbox/'):value={'url':'http://preview.test','expiresAt':123}
        else:value={'id':'one','project':'default','state':'running','isolation':'container','network':'internet','node':None,'epoch':1,'agent':{'url':'http://agent.test'},'files':True,'endpoints':[],'usage':None,'issues':[],'createdAt':'','updatedAt':'','expiresAt':None}
        return httpx.Response(HTTPStatus.OK,json=value)
class Tools(unittest.TestCase):
    def test_sync_and_async_native_handles(self):
        async def exercise(client,peer):
            async def take(value):return await value if hasattr(value,'__await__') else value
            box=await take(client.sandbox('one'))
            self.assertEqual(await take(box.desktop.screenshot()),PNG)
            await take(box.desktop.click(20,30));await take(box.desktop.type('text'));await take(box.desktop.key('Return'));await take(box.desktop.move(4,5));await take(box.desktop.scroll(0,1))
            self.assertEqual(await take(box.browser.screenshot('https://page.test')),PNG)
            await take(box.browser(engine='lightpanda'))
            self.assertEqual([json.loads(body) for path,_,body in peer.calls if path=='/_hermitbox/browser'],[{'engine':'lightpanda'}])
            peer.engines=None
            with self.assertRaisesRegex(HermitboxError,'does not offer the lightpanda browser engine'):
                await take(box.browser(engine='lightpanda'))
            peer.engines=['chromium','lightpanda']
            access=await take(box.ssh());self.assertEqual(access.key,'PRIVATE-ONCE');self.assertNotIn('PRIVATE-ONCE',repr(access));self.assertNotIn('PRIVATE-ONCE',json.dumps(access.to_dict()))
            self.assertEqual([json.loads(body) for path,_,body in peer.calls if path=='/v1/sandboxes/one/ssh'],[{'id':'a'}])
            self.assertEqual((await take(box.mounts()))[0]['bucket'],'s3://test')
            self.assertEqual(access.transport,'tcp')
            peer.ssh_transport=False
            with self.assertRaisesRegex(HermitboxError,'supported transport'):
                await take(box.ssh())
            self.assertTrue(any(path=='/_hermitbox/ssh/a' for path,_,_ in peer.calls))
            await take(box.ssh.revoke())
            self.assertTrue(all(auth=='Bearer scoped' for path,auth,_ in peer.calls if path.startswith('/_hermitbox/')))
        peer=Peer()
        with Hermitbox(url='http://control.test',key='project',transport=httpx.MockTransport(peer.handle)) as client:asyncio.run(exercise(client,peer))
        async def main():
            peer=Peer()
            async with Hermitbox(url='http://control.test',key='project',transport=httpx.MockTransport(peer.handle)) as client:await exercise(client,peer)
        asyncio.run(main())
