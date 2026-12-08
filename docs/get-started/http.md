---
title: Connect with plain HTTP
description: Call the Hermitbox API from any language with your API URL and project key, starting with one read-only curl request.
agent: >-
  Read my Hermitbox project over the HTTP API with `curl`. Use the API URL the installer printed
  and the key from `hermitbox config key`, or a server install's welcome page, and set them as
  `HERMITBOX_API_URL` and `HERMITBOX_API_KEY` in the shell's private environment. If you can't
  find them, ask me to set them; never copy the key into a file or this chat. Run the page's
  request and tell me the install's default tier. It only reads, so create no sandbox.
---

# Connect with plain HTTP

Call Hermitbox from any language that speaks HTTP. This page uses `curl` and your project key as a
bearer token.

1. Find the API URL and project key. A server install prints both and shows them on its welcome
   page. An install as your own user prints the API URL (`http://127.0.0.1:7331` unless that port
   was taken), and `hermitbox config key` prints the key.
2. Set `HERMITBOX_API_URL` and `HERMITBOX_API_KEY` in your shell's private environment.
3. Run this to read your project and the install's default tier.

```sh
curl --fail --silent --show-error "${HERMITBOX_API_URL%/}/v1/project" \
  --header "Authorization: Bearer $HERMITBOX_API_KEY"
```

The request only reads configuration, so it creates no sandbox. Create requests must respect the
reported tier: images need containers, and process and Wasm refuse them. The
[API reference](../reference/api.md) describes lifecycle operations, capabilities, errors and
webhook signing.
