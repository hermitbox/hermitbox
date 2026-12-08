# SPDX-License-Identifier: Apache-2.0
"""One lifecycle and eager-command surface, with private HTTP and capability transports."""
import asyncio as _asyncio
import time as _time
from http import HTTPStatus as _HTTPStatus
from urllib.parse import quote, urlencode
from uuid import uuid4
import httpx as _httpx
from ._transport import HermitboxError
from .template import _step_timeout
from .tools import Desktop,Browser,Ssh,AsyncDesktop,AsyncBrowser,AsyncSsh
from .git import Git,AsyncGit
from .shell import Shell,AsyncShell
from .duration import seconds
from .agent import Agent
from .kernels import Kernel, AsyncKernel
from .async_agent import AsyncAgent
from .duration import make_options
from .files import Files, AsyncFiles
from .generated.models import Sandbox as SandboxView, Snapshot as SnapshotView
from .generated.types import Unset
from .generated.defaults import SDK_DEFAULTS
from .run import CommandStream, AsyncCommandStream

def _restarting(error):
    """While a sandbox restarts, the edge answers that its agent is unavailable."""
    return isinstance(error,_httpx.TransportError) or error.code=='not_running' or error.status in (_HTTPStatus.BAD_GATEWAY,_HTTPStatus.SERVICE_UNAVAILABLE,_HTTPStatus.GATEWAY_TIMEOUT)

class Snapshot:
    def __init__(self, http, view, sandbox): self._http,self._view,self._sandbox=http,view,sandbox
    @property
    def id(self): return self._view.id
    def fork(self, *, key=None, **options):
        view=self._http.request(f'/v1/snapshots/{quote(self.id,safe="")}/sandboxes','POST',make_options(options),key or str(uuid4()))
        box=Sandbox(self._http,SandboxView.from_dict(view))
        if options.get('start',True) is not False and box._view.template_preview and box.state=='running':
            try:box.prepare_preview()
            except BaseException as error:
                if isinstance(error,HermitboxError):error.details={'sandboxId':box.id,'cause':error.details}
                error.add_note('Sandbox retained for inspection: '+box.id);raise
        return box
    def delete(self): return self._http.request(f'/v1/sandboxes/{quote(self._sandbox,safe="")}/snapshots/{quote(self.id,safe="")}','DELETE')

class Sandbox:
    def __init__(self,http,view):
        self._http,self._view=http,view
        self.preview_url = None
        self._agent=Agent(http,self.id)
        self.desktop,self.browser,self.ssh=Desktop(self._agent),Browser(self._agent),Ssh(self._agent,http,self.id)
        self.git=Git(self.run,self.spawn,self.isolation)
        self.files=Files(http,self.id,self._agent,lambda:self._view)
    @property
    def id(self):return self._view.id
    def python(self, *, context=''): return Kernel.open(self._agent, 'python', context)
    def javascript(self, *, context=''): return Kernel.open(self._agent, 'javascript', context)
    def mounts(self):return self._agent.request('/_hermitbox/mounts')['mounts']
    def kernels(self):
        from .generated.kernels import KERNEL_DEFAULTS
        self._agent.require_kernels(KERNEL_DEFAULTS['version'])
        return self._agent.request('/_hermitbox/kernels')['kernels']
    @property
    def state(self):return self._view.state
    @property
    def isolation(self):return self._view.isolation
    @property
    def network_mode(self):
        """The network policy it holds, internet or none, as last read."""
        return self._view.network
    @property
    def guarantees(self):return {} if isinstance(self._view.guarantees,Unset) else self._view.guarantees.to_dict()
    @property
    def backend(self):return None if isinstance(self._view.backend,Unset) else self._view.backend.to_dict()
    @property
    def units(self):return None if isinstance(self._view.units,Unset) else self._view.units
    def prepare_preview(self,timeout=None):
        """Wait for the project's readiness check, then expose its port; `timeout` shortens the wait."""
        preview = self._view.template_preview
        if isinstance(preview, Unset):
            return
        if self.state != 'running':
            raise HermitboxError(0, {'error': {'code': 'template_not_ready', 'message': 'Template sandbox is not running', 'details': {'sandboxId': self.id}}})
        started = _time.monotonic()
        asked = SDK_DEFAULTS['templateStepTimeoutSeconds'] if timeout is None else min(SDK_DEFAULTS['templateStepTimeoutSeconds'], seconds(timeout))
        # A new or restarted sandbox's agent can take a while to answer, and its token with it.
        while True:
            try:self._agent.raw('/_hermitbox/health',timeout=max(started+asked-_time.monotonic(),0.001));break
            except (HermitboxError,_httpx.TransportError) as error:
                if not _restarting(error) or _time.monotonic()>started+asked:raise
                _time.sleep(0.1)
        limit = _step_timeout(self.exec_limit_seconds())
        deadline = started + min(limit, asked)
        # A sandbox that restarts as this runs cuts the check off: wait for its agent, check again.
        while True:
            while True:
                try:self._agent.raw('/_hermitbox/health',timeout=max(deadline-_time.monotonic(),0.001));break
                except (HermitboxError,_httpx.TransportError) as error:
                    if not _restarting(error) or _time.monotonic()>deadline:raise
                    _time.sleep(0.1)
            try:result = self.run(preview.check, timeout=max(1, int(deadline - _time.monotonic())));break
            except (HermitboxError,_httpx.TransportError) as error:
                if not _restarting(error) or _time.monotonic()>deadline:raise
                self._agent.invalidate()
        if result.code != 0:
            raise HermitboxError(0, {'error': {'code': 'template_not_ready', 'message': 'Template readiness check failed', 'details': {'sandboxId': self.id, 'code': result.code, 'timedOut': result.timed_out}}})
        self.preview_url = self.expose(preview.port)
    def _command_options(self,options):
        cwd=getattr(self._view,'workdir',None)
        return ({'cwd':cwd,**options} if cwd is not None and not isinstance(cwd,Unset) else options)
    def _path(self,suffix=''):return f'/v1/sandboxes/{quote(self.id,safe="")}{suffix}'
    def refresh(self):self._view=SandboxView.from_dict(self._http.request(self._path()));self._agent.invalidate();return self
    def spawn(self,command,**options):return self._agent.start(command,**self._command_options(options))
    def exec_limit_seconds(self):
        """The longest a command may run here, when the sandbox's project caps it."""
        return self._agent.token().get('maxExecSeconds')
    def run(self,command,**options):return CommandStream(self.spawn(command,**{'timeout':SDK_DEFAULTS['runTimeoutSeconds'],**options}),False).result()
    def stream(self,command,**options):return CommandStream(self.spawn(command,**{'timeout':SDK_DEFAULTS['runTimeoutSeconds'],**options}))
    def write(self,path,data):return self.files.write(path,data)
    def read(self,path):return self.files.read(path)
    def read_bytes(self,path):return self.files.read_bytes(path)
    def read_stream(self,path):return self.files.read_stream(path)
    def terminal(self,**options):return self._agent.terminal(**options)
    def mcp_url(self):
        token=self._agent.token()
        return token['url'].rstrip('/')+'/_hermitbox/mcp?'+urlencode({'token':token['token']})
    def expose(self,port):return self._agent.expose(port)
    def unexpose(self,port):return self._agent.unexpose(port)
    def network(self,mode):self._view=SandboxView.from_dict(self._http.request(self._path('/network'),'POST',{'network':mode}));self._agent.invalidate();return self
    def snapshot(self):
        """A snapshot of a running sandbox restarts it. When this handle prepared its preview, this
        returns once it serves again: its agent answers and the preview passes its check."""
        view=SnapshotView.from_dict(self._http.request(self._path('/snapshots'),'POST'))
        if self.state=='running' and self.preview_url is not None:
            self._agent.invalidate();self.prepare_preview()
        return Snapshot(self._http,view,self.id)
    def snapshots(self):return [Snapshot(self._http,SnapshotView.from_dict(v),self.id) for v in self._http.request(self._path('/snapshots'))['snapshots']]
    def _action(self,verb):self._view=SandboxView.from_dict(self._http.request(self._path('/'+verb),'POST')['sandbox']);self._agent.invalidate();return self
    def start(self):return self._action('start')
    def stop(self):return self._action('stop')
    def sleep(self):return self._action('sleep')
    def wake(self):return self._action('wake')
    def rest(self):return self._action('rest')
    def delete(self):self._agent.invalidate();return self._http.request(self._path(),'DELETE')
    def endpoints(self):return self._http.request(self._path('/endpoints'))['endpoints']
    def processes(self):return self._agent.processes()
    def kill_all(self):return self._agent.request_v2('/_hermitbox/processes/kill-all','POST')
    def shell(self,**options):return Shell(self._agent,self._agent.request_v2('/_hermitbox/shells','POST',self._command_options(options))['id'])
    def sync(self,local_dir,remote_dir):return self.files.sync(local_dir,remote_dir)
    def _lifetime(self,**body):self._view=SandboxView.from_dict(self._http.request(self._path('/lifetime'),'POST',body));return self
    def keep_alive(self,duration):return self._lifetime(keepAlive=seconds(duration))
    def set_ttl(self,duration):return self._lifetime(ttl=seconds(duration))
    def set_idle(self,duration):return self._lifetime(idle=seconds(duration))
    def why(self):return self._http.request(self._path('/why'))
    def metrics(self,*,since=None):return self._http.request(self._path('/metrics')+('?' + urlencode({'since':since}) if since else ''))
    def top(self,*,since=None,follow=True):
        path=self._path('/metrics/stream')+'?'+urlencode({'follow':str(follow).lower(),**({'since':since} if since else {})})
        yield from self._http.lines(path)
    def wait_until(self,state,timeout=SDK_DEFAULTS['runTimeoutSeconds']):
        import time
        from ._transport import HermitboxError
        deadline=time.monotonic()+seconds(timeout)
        while time.monotonic()<deadline:
            self.refresh()
            if self.state==state:return self
            if self.state=='failed':raise HermitboxError(0,{'error':{'code':'sandbox_failed','message':'Sandbox entered failed state'}})
            time.sleep(0.1)
        raise HermitboxError(0,{'error':{'code':'wait_timeout','message':f'Sandbox did not reach {state}'}})
    def events(self,since=None,*,follow=False):
        query=urlencode({'stream':'true','follow':str(follow).lower(),**({'since':since} if since else {})})
        yield from self._http.lines(self._path('/events')+'?'+query)
    def _logs_path(self,tail=None,since=None,follow=False):
        if tail is not None and (not isinstance(tail,int) or isinstance(tail,bool) or tail<0):
            raise ValueError("tail is a non-negative integer")
        query={'follow':str(follow).lower(),**({'since':since} if since else {}),**({'tail':tail} if tail is not None else {})}
        return self._path('/logs')+'?'+urlencode(query)
    def logs(self,*,tail=None,since=None,follow=False):
        # The public API reads a sandbox that isn't running from its stored log, without waking it.
        for line in self._http.lines(self._logs_path(tail,since,follow)):
            if 'error' in line:raise HermitboxError(0,line)
            yield line

class AsyncSnapshot(Snapshot):
    async def fork(self,*,key=None,**options):
        view=await self._http.request(f'/v1/snapshots/{quote(self.id,safe="")}/sandboxes','POST',make_options(options),key or str(uuid4()))
        box=AsyncSandbox(self._http,SandboxView.from_dict(view))
        if options.get('start',True) is not False and box._view.template_preview and box.state=='running':
            try:await box.prepare_preview()
            except BaseException as error:
                if isinstance(error,HermitboxError):error.details={'sandboxId':box.id,'cause':error.details}
                error.add_note('Sandbox retained for inspection: '+box.id);raise
        return box
    async def delete(self):return await self._http.request(f'/v1/sandboxes/{quote(self._sandbox,safe="")}/snapshots/{quote(self.id,safe="")}','DELETE')

class AsyncSandbox(Sandbox):
    def __init__(self,http,view):
        self._http,self._view=http,view
        self.preview_url = None
        self._agent=AsyncAgent(http,self.id)
        self.desktop,self.browser,self.ssh=AsyncDesktop(self._agent),AsyncBrowser(self._agent),AsyncSsh(self._agent,http,self.id)
        self.git=AsyncGit(self.run,self.spawn,self.isolation)
        self.files=AsyncFiles(http,self.id,self._agent,lambda:self._view)
    async def refresh(self):self._view=SandboxView.from_dict(await self._http.request(self._path()));self._agent.invalidate();return self
    async def prepare_preview(self,timeout=None):
        preview = self._view.template_preview
        if isinstance(preview, Unset):
            return
        if self.state != 'running':
            raise HermitboxError(0, {'error': {'code': 'template_not_ready', 'message': 'Template sandbox is not running', 'details': {'sandboxId': self.id}}})
        started = _time.monotonic()
        asked = SDK_DEFAULTS['templateStepTimeoutSeconds'] if timeout is None else min(SDK_DEFAULTS['templateStepTimeoutSeconds'], seconds(timeout))
        # A new or restarted sandbox's agent can take a while to answer, and its token with it.
        while True:
            try:await self._agent.raw('/_hermitbox/health',timeout=max(started+asked-_time.monotonic(),0.001));break
            except (HermitboxError,_httpx.TransportError) as error:
                if not _restarting(error) or _time.monotonic()>started+asked:raise
                await _asyncio.sleep(0.1)
        limit = _step_timeout(await self.exec_limit_seconds())
        deadline = started + min(limit, asked)
        while True:
            while True:
                try:await self._agent.raw('/_hermitbox/health',timeout=max(deadline-_time.monotonic(),0.001));break
                except (HermitboxError,_httpx.TransportError) as error:
                    if not _restarting(error) or _time.monotonic()>deadline:raise
                    await _asyncio.sleep(0.1)
            try:result = await self.run(preview.check, timeout=max(1, int(deadline - _time.monotonic())));break
            except (HermitboxError,_httpx.TransportError) as error:
                if not _restarting(error) or _time.monotonic()>deadline:raise
                self._agent.invalidate()
        if result.code != 0:
            raise HermitboxError(0, {'error': {'code': 'template_not_ready', 'message': 'Template readiness check failed', 'details': {'sandboxId': self.id, 'code': result.code, 'timedOut': result.timed_out}}})
        self.preview_url = await self.expose(preview.port)
    async def spawn(self,command,**options):return await self._agent.start(command,**self._command_options(options))
    async def exec_limit_seconds(self):
        """The longest a command may run here, when the sandbox's project caps it."""
        return (await self._agent.token()).get('maxExecSeconds')
    async def python(self, *, context=''): return await AsyncKernel.open(self._agent, 'python', context)
    async def javascript(self, *, context=''): return await AsyncKernel.open(self._agent, 'javascript', context)
    async def mounts(self):return (await self._agent.request('/_hermitbox/mounts'))['mounts']
    async def kernels(self):
        from .generated.kernels import KERNEL_DEFAULTS
        await self._agent.require_kernels(KERNEL_DEFAULTS['version'])
        return (await self._agent.request('/_hermitbox/kernels'))['kernels']
    def run(self,command,**options):return AsyncCommandStream(self.spawn(command,**{'timeout':SDK_DEFAULTS['runTimeoutSeconds'],**options}),False)._task
    def stream(self,command,**options):return AsyncCommandStream(self.spawn(command,**{'timeout':SDK_DEFAULTS['runTimeoutSeconds'],**options}))
    async def write(self,path,data):return await self.files.write(path,data)
    async def read(self,path):return await self.files.read(path)
    async def read_bytes(self,path):return await self.files.read_bytes(path)
    def read_stream(self,path):return self.files.read_stream(path)
    async def terminal(self,**options):return await self._agent.terminal(**options)
    async def mcp_url(self):
        token=await self._agent.token()
        return token['url'].rstrip('/')+'/_hermitbox/mcp?'+urlencode({'token':token['token']})
    async def expose(self,port):return await self._agent.expose(port)
    async def unexpose(self,port):return await self._agent.unexpose(port)
    async def network(self,mode):self._view=SandboxView.from_dict(await self._http.request(self._path('/network'),'POST',{'network':mode}));self._agent.invalidate();return self
    async def snapshot(self):
        view=SnapshotView.from_dict(await self._http.request(self._path('/snapshots'),'POST'))
        if self.state=='running' and self.preview_url is not None:
            self._agent.invalidate();await self.prepare_preview()
        return AsyncSnapshot(self._http,view,self.id)
    async def snapshots(self):return [AsyncSnapshot(self._http,SnapshotView.from_dict(v),self.id) for v in (await self._http.request(self._path('/snapshots')))['snapshots']]
    async def _action(self,verb):self._view=SandboxView.from_dict((await self._http.request(self._path('/'+verb),'POST'))['sandbox']);self._agent.invalidate();return self
    async def start(self):return await self._action('start')
    async def stop(self):return await self._action('stop')
    async def sleep(self):return await self._action('sleep')
    async def wake(self):return await self._action('wake')
    async def rest(self):return await self._action('rest')
    async def delete(self):self._agent.invalidate();return await self._http.request(self._path(),'DELETE')
    async def endpoints(self):return (await self._http.request(self._path('/endpoints')))['endpoints']
    async def processes(self):return await self._agent.processes()
    async def kill_all(self):return await self._agent.request_v2('/_hermitbox/processes/kill-all','POST')
    async def shell(self,**options):return AsyncShell(self._agent,(await self._agent.request_v2('/_hermitbox/shells','POST',self._command_options(options)))['id'])
    async def sync(self,local_dir,remote_dir):return await self.files.sync(local_dir,remote_dir)
    async def _lifetime(self,**body):self._view=SandboxView.from_dict(await self._http.request(self._path('/lifetime'),'POST',body));return self
    async def keep_alive(self,duration):return await self._lifetime(keepAlive=seconds(duration))
    async def set_ttl(self,duration):return await self._lifetime(ttl=seconds(duration))
    async def set_idle(self,duration):return await self._lifetime(idle=seconds(duration))
    async def why(self):return await self._http.request(self._path('/why'))
    async def metrics(self,*,since=None):return await self._http.request(self._path('/metrics')+('?' + urlencode({'since':since}) if since else ''))
    async def top(self,*,since=None,follow=True):
        path=self._path('/metrics/stream')+'?'+urlencode({'follow':str(follow).lower(),**({'since':since} if since else {})})
        async for sample in self._http.lines(path):yield sample
    async def wait_until(self,state,timeout=SDK_DEFAULTS['runTimeoutSeconds']):
        import asyncio
        from ._transport import HermitboxError
        deadline=asyncio.get_running_loop().time()+seconds(timeout)
        while asyncio.get_running_loop().time()<deadline:
            await self.refresh()
            if self.state==state:return self
            if self.state=='failed':raise HermitboxError(0,{'error':{'code':'sandbox_failed','message':'Sandbox entered failed state'}})
            await asyncio.sleep(0.1)
        raise HermitboxError(0,{'error':{'code':'wait_timeout','message':f'Sandbox did not reach {state}'}})
    async def events(self,since=None,*,follow=False):
        query=urlencode({'stream':'true','follow':str(follow).lower(),**({'since':since} if since else {})})
        async for event in self._http.lines(self._path('/events')+'?'+query):yield event
    async def logs(self,*,tail=None,since=None,follow=False):
        async for line in self._http.lines(self._logs_path(tail,since,follow)):
            if 'error' in line:raise HermitboxError(0,line)
            yield line
