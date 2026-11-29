---
title: Connect Python
---

# Connect Python

Create a sandbox, run a command, and delete it from Python with the Hermitbox SDK.

1. Install `hermitbox` in your application's Python environment.
2. Set `HERMITBOX_API_URL` and `HERMITBOX_API_KEY` in that process's private environment.
3. Run this with the same Python interpreter.

```python
import os

from hermitbox import Hermitbox

# Connect with the URL and key from the environment.
with Hermitbox(
    url=os.environ['HERMITBOX_API_URL'],
    key=os.environ['HERMITBOX_API_KEY'],
) as hb:
    # Use the install's default tier. A container also needs an image.
    isolation = hb.project()['defaults']['isolation']
    image = {'image': 'alpine:3.22'} if isolation == 'container' else {}
    box = hb.sandbox(isolation=isolation, **image)

    try:
        # Run a command and stop if it failed.
        result = box.run('echo hello')
        if result.code != 0:
            raise RuntimeError(result.stderr)
        print(result.stdout)  # hello
    finally:
        # Delete the sandbox, even when something failed.
        box.delete()
```

This names the reported default tier and adds an image only for containers. An unavailable
named tier is refused. See [tier limits](../reference/tiers.md) and the
[sync and async SDK reference](../../sdk/python/README.md).
