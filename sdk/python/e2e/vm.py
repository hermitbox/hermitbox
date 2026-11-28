# SPDX-License-Identifier: Apache-2.0
"""Use both Python client modes against an actual installed VM selected by the fixture."""
import asyncio
import inspect
import os
from uuid import uuid4
from hermitbox import Hermitbox


async def exercise(client, mode):
    async def take(value):
        return await value if inspect.isawaitable(value) else value
    box = await take(client.sandbox(os.environ['HERMITBOX_VM_SANDBOX']))
    assert box.isolation == 'vm'
    proof = str(uuid4())
    path = 'python-' + mode
    await take(box.write(path, proof))
    result = await take(box.run(['/bin/sh', '-c', 'cat "$1"', 'vm-python', path]))
    assert result.code == 0 and result.stdout == proof
    assert await take(box.read(path)) == proof


with Hermitbox(url=os.environ['HERMITBOX_API_URL'], key=os.environ['HERMITBOX_API_KEY']) as client:
    asyncio.run(exercise(client, 'sync'))


async def main():
    async with Hermitbox(url=os.environ['HERMITBOX_API_URL'], key=os.environ['HERMITBOX_API_KEY']) as client:
        await exercise(client, 'async')


asyncio.run(main())
