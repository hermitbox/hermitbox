# SPDX-License-Identifier: Apache-2.0
"""Both client transports negotiate with an ordinary local WebSocket peer."""
import asyncio
import unittest
from unittest.mock import AsyncMock, Mock

from websockets.asyncio.server import serve

from hermitbox.agent import Agent
from hermitbox.async_agent import AsyncAgent


class AgentSockets(unittest.IsolatedAsyncioTestCase):
    async def test_sync_and_async_sockets_on_the_installed_websockets(self):
        async def echo(connection):
            self.assertEqual(connection.subprotocol, "hermitbox")
            await connection.send(await connection.recv())

        async with serve(echo, "127.0.0.1", 0, subprotocols=["hermitbox"]) as server:
            host, port = server.sockets[0].getsockname()[:2]
            token = {"url": f"http://{host}:{port}", "token":"fixture", "expiresAt": 4102444800}

            def synchronous():
                agent = Agent(Mock(request=Mock(return_value=token)), "box")
                with agent.socket("/_hermitbox/terminal") as connection:
                    connection.send("sync")
                    return connection.recv(timeout=3)

            self.assertEqual(await asyncio.to_thread(synchronous), "sync")
            agent = AsyncAgent(Mock(request=AsyncMock(return_value=token)), "box")
            socket = await agent.socket("/_hermitbox/terminal")
            try:
                await socket.send("async")
                self.assertEqual(await asyncio.wait_for(socket.recv(), timeout=3), "async")
            finally:
                await socket.close()
