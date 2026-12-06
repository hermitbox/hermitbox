# SPDX-License-Identifier: Apache-2.0
"""Native service adapters share agent transport; SSH keys have no serializable/repr field."""
from urllib.parse import quote
from .generated.tools import TOOL_DEFAULTS
from ._transport import HermitboxError

class SshAccess:
    __slots__=('address','__key','__agent')
    def __init__(self,address,key,agent=None):
        if address.get('transport') not in ('tcp','websocket'):
            raise HermitboxError(0,{'error':{'code':'unsupported','message':'SSH registration did not return a supported transport'}})
        self.address,self.__key,self.__agent=address,key,agent
    def __getattr__(self,name):
        fields={'host_key':'hostKey','expires_at':'expiresAt','web_socket_url':'webSocketUrl'}
        try:return self.address[fields.get(name,name)]
        except KeyError:raise AttributeError(name) from None
    @property
    def key(self):return self.__key
    @property
    def transport(self):return self.address['transport']
    def connect(self):
        if not self.address.get('webSocketUrl') or self.__agent is None:
            raise HermitboxError(0,{'error':{'code':'unsupported','message':'This SSH lease does not advertise WebSocket transport'}})
        return self.__agent.socket('/_hermitbox/ssh/'+quote(self.address['id'],safe='')+'/connect')
    def to_dict(self):return dict(self.address)
    def __repr__(self):return f'SshAccess({self.address!r})'

class Desktop:
    def __init__(self,agent):self.agent=agent
    def _check(self):
        health=self.agent.request('/_hermitbox/health')
        if health.get('toolsVersion',0)<TOOL_DEFAULTS['version']:raise HermitboxError(0,{'error':{'code':'unsupported','message':'This agent does not provide native tools'}})
    def _request(self,path,body=None):
        self._check()
        return self.agent.request('/_hermitbox/'+path,'POST',body)
    def __call__(self):return self._request('desktop')
    def screenshot(self):
        self._check()
        return self.agent.raw('/_hermitbox/desktop/screenshot','POST').content
    def click(self,x,y):return self._request('desktop/click',{'x':x,'y':y})
    def move(self,x,y):return self._request('desktop/move',{'x':x,'y':y})
    def type(self,text):return self._request('desktop/type',{'text':text})
    def key(self,combo):return self._request('desktop/key',{'combo':combo})
    def scroll(self,dx,dy):return self._request('desktop/scroll',{'dx':dx,'dy':dy})
def _engine_refused(engine,health):
    """An earlier agent ignores a named engine and would serve Chromium in its place."""
    if engine not in (None,'chromium') and engine not in (health.get('browserEngines') or ()):
        return HermitboxError(0,{'error':{'code':'unsupported','message':f'This agent does not offer the {engine} browser engine; upgrade Hermitbox'}})
class Browser(Desktop):
    """The headless browser: engine 'chromium', the default; 'lightpanda', which serves CDP
    without rendering pixels, so a screenshot asked of it is refused; or 'kitesurf', which renders
    on workerd and has no screencast."""
    def _engine(self,engine):
        if engine in (None,'chromium'):return
        refused=_engine_refused(engine,self.agent.request('/_hermitbox/health'))
        if refused:raise refused
    def __call__(self,engine=None):
        if engine is None:return self._request('browser')
        self._engine(engine)
        return self._request('browser',{'engine':engine})
    def screenshot(self,url,engine=None):
        self._check()
        self._engine(engine)
        return self.agent.raw('/_hermitbox/browser/screenshot','POST',json_body={'url':url} if engine is None else {'url':url,'engine':engine}).content
class Ssh(Desktop):
    def __init__(self,agent,http,id):super().__init__(agent);self.http,self.path=http,f'/v1/sandboxes/{quote(id,safe="")}/ssh'
    def __call__(self):
        created=self._request('ssh')
        try:return SshAccess(self.http.request(self.path,'POST',{'id':created['id']}),created['key'],self.agent)
        except BaseException:
            try:self.agent.request('/_hermitbox/ssh/'+quote(created['id'],safe=''),'DELETE')
            except Exception:pass
            raise
    def revoke(self):return self.http.request(self.path,'DELETE')
    def connect(self,lease):return self.agent.socket('/_hermitbox/ssh/'+quote(lease,safe='')+'/connect')

class AsyncDesktop:
    def __init__(self,agent):self.agent=agent
    async def _check(self):
        health=await self.agent.request('/_hermitbox/health')
        if health.get('toolsVersion',0)<TOOL_DEFAULTS['version']:raise HermitboxError(0,{'error':{'code':'unsupported','message':'This agent does not provide native tools'}})
    async def _request(self,path,body=None):
        await self._check()
        return await self.agent.request('/_hermitbox/'+path,'POST',body)
    async def __call__(self):return await self._request('desktop')
    async def screenshot(self):
        await self._check()
        return (await self.agent.raw('/_hermitbox/desktop/screenshot','POST')).content
    async def click(self,x,y):return await self._request('desktop/click',{'x':x,'y':y})
    async def move(self,x,y):return await self._request('desktop/move',{'x':x,'y':y})
    async def type(self,text):return await self._request('desktop/type',{'text':text})
    async def key(self,combo):return await self._request('desktop/key',{'combo':combo})
    async def scroll(self,dx,dy):return await self._request('desktop/scroll',{'dx':dx,'dy':dy})
class AsyncBrowser(AsyncDesktop):
    """The headless browser, as Browser."""
    async def _engine(self,engine):
        if engine in (None,'chromium'):return
        refused=_engine_refused(engine,await self.agent.request('/_hermitbox/health'))
        if refused:raise refused
    async def __call__(self,engine=None):
        if engine is None:return await self._request('browser')
        await self._engine(engine)
        return await self._request('browser',{'engine':engine})
    async def screenshot(self,url,engine=None):
        await self._check()
        await self._engine(engine)
        return (await self.agent.raw('/_hermitbox/browser/screenshot','POST',json_body={'url':url} if engine is None else {'url':url,'engine':engine})).content
class AsyncSsh(AsyncDesktop):
    def __init__(self,agent,http,id):super().__init__(agent);self.http,self.path=http,f'/v1/sandboxes/{quote(id,safe="")}/ssh'
    async def __call__(self):
        created=await self._request('ssh')
        try:return SshAccess(await self.http.request(self.path,'POST',{'id':created['id']}),created['key'],self.agent)
        except BaseException:
            try:await self.agent.request('/_hermitbox/ssh/'+quote(created['id'],safe=''),'DELETE')
            except Exception:pass
            raise
    async def revoke(self):return await self.http.request(self.path,'DELETE')
    async def connect(self,lease):return await self.agent.socket('/_hermitbox/ssh/'+quote(lease,safe='')+'/connect')
