---
title: Connect GitHub Actions
description: Run a command in a Hermitbox sandbox from a GitHub Actions workflow step.
agent: >-
  Add a Hermitbox step to my GitHub Actions workflow. Check that my install has an address the
  runner can reach; a hosted runner can't reach a loopback install. Have me set the repository
  Actions variable `HERMITBOX_API_URL` and the secret `HERMITBOX_API_KEY` myself, and set
  `HERMITBOX_IMAGE` to `alpine:3.22` only for the container tier. Then add the page's step to a
  job: it runs `echo hello` and deletes its sandbox. Never copy the key into the workflow or this
  chat.
---

# Connect GitHub Actions

Run a command in a Hermitbox sandbox from a GitHub Actions workflow step. The Action creates
the sandbox, runs the command and deletes the sandbox.

1. Host Hermitbox at an address your Actions runner can reach; hosted runners cannot reach a private loopback install.
2. Set repository Actions variable `HERMITBOX_API_URL` and secret `HERMITBOX_API_KEY`. Set variable
   `HERMITBOX_IMAGE` to `alpine:3.22` for containers; leave it empty for process or Wasm.
3. Put this step in a workflow job. The Action runs `echo hello` and deletes its sandbox.

```yaml
- uses: hermitbox/hermitbox/action@v0.2.11
  with:
    url: ${{ vars.HERMITBOX_API_URL }}
    key: ${{ secrets.HERMITBOX_API_KEY }}
    image: ${{ vars.HERMITBOX_IMAGE }}
    run: echo hello
```

The Action's tag follows the repository's release version. Images need the container tier. An
empty image selects the host's default tier and never substitutes a weaker isolation. See the
[Action inputs](../../action/action.yml) and [tier boundaries](../reference/tiers.md).
