---
title: Connect Python
---

1. Install `hermitbox` in your application's Python environment.
2. Set `HERMITBOX_API_URL` and `HERMITBOX_API_KEY` in that process's private environment.
3. Run this with the same Python interpreter.

```python
import os
from hermitbox import Hermitbox
with Hermitbox(url=os.environ['HERMITBOX_API_URL'], key=os.environ['HERMITBOX_API_KEY']) as hermitbox:
    defaults = hermitbox.project()['defaults']
    options = {'image': 'alpine:3.22'} if defaults['isolation'] == 'container' else {}
    box = hermitbox.sandbox(isolation=defaults['isolation'], **options)
    try:
        result = box.run('echo hello')
        print(result.stdout)
        assert result.code == 0
    finally:
        box.delete()
```

This names the reported default tier and adds an image only for containers. An unavailable
named tier is refused. See [tier limits](../tiers.md) and the
[sync and async SDK reference](../../sdk/python/README.md).
