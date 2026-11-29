---
title: Connect GitHub Actions
---

# Connect GitHub Actions

Run a command inside a Hermitbox sandbox from a GitHub Actions workflow step.

1. Host Hermitbox at an address your Actions runner can reach; hosted runners cannot reach a private loopback install.
2. Set repository Actions variable `HERMITBOX_API_URL` and secret `HERMITBOX_API_KEY`. Set variable
   `HERMITBOX_IMAGE` to `alpine:3.22` for containers; leave it empty for process or Wasm.
3. Put this step in a workflow job. The Action runs `echo hello` and deletes its sandbox.

```yaml
- uses: hermitbox/hermitbox/action@v0.2.1
  with:
    url: ${{ vars.HERMITBOX_API_URL }}
    key: ${{ secrets.HERMITBOX_API_KEY }}
    image: ${{ vars.HERMITBOX_IMAGE }}
    run: echo hello
```

The tag follows the repository's release version. Images require containers; empty image selects the host default without
substituting a weaker isolation. [Action inputs](../../action/action.yml), [tier boundaries](../reference/tiers.md).
