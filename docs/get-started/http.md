---
title: Connect with plain HTTP
---

# Connect with plain HTTP

Call the Hermitbox HTTP API directly with `curl` and a project bearer token.

1. Copy the API URL and project key the installer printed (or from a server install's welcome page).
2. Set `HERMITBOX_API_URL` and `HERMITBOX_API_KEY` in your shell's private environment.
3. Run this to read your project and the install's default tier.

```sh
curl --fail --silent --show-error "${HERMITBOX_API_URL%/}/v1/project" \
  --header "Authorization: Bearer $HERMITBOX_API_KEY"
```

This reads configuration; it does not create a sandbox. Create requests must respect the
reported tier: images need containers, while process and Wasm refuse them. The
[API reference](../reference/api.md) describes lifecycle operations, capabilities, errors and webhook signing.
