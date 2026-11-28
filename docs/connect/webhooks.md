---
title: Connect webhooks
---

1. Prepare your HTTPS receiver and choose a new file in an existing private directory for its signing secret.
2. Set `HERMITBOX_API_URL`, `HERMITBOX_API_KEY`, `HERMITBOX_WEBHOOK_URL` and `HERMITBOX_WEBHOOK_FILE` privately;
   install `hermitbox` in the Node program that registers the receiver.
3. Run this once. Keep the saved file private: the signing secret is returned only at registration.

```ts
import { writeFileSync } from 'node:fs'
import { Hermitbox } from 'hermitbox'
const { HERMITBOX_API_URL: url, HERMITBOX_API_KEY: key, HERMITBOX_WEBHOOK_URL: receiver, HERMITBOX_WEBHOOK_FILE: file } = process.env
if (!url || !key || !receiver || !file) throw new Error('Set the four webhook environment variables')
const hermitbox = new Hermitbox({ url, key })
const hook = await hermitbox.webhook({ url: receiver, kinds: ['created', 'deleted'] })
try {
  writeFileSync(file, JSON.stringify({ id: hook.id, secret: hook.secret }) + '\n', { mode: 0o600, flag: 'wx' })
} catch (error) {
  await hook.delete()
  throw error
}
console.log('Webhook registered')
```

The file is created without overwriting an existing path; the block never prints the secret.
Verify timestamp and HMAC on the exact received bytes, deduplicate delivery IDs and acknowledge
promptly. [Signing, retries and dead letters](../api.md#lifecycle-webhooks) describe the receiver contract.
Private destinations need the host's allowlist; a caller cannot relax it. Events still reflect
the selected [tier's lifecycle limits](../tiers.md).
