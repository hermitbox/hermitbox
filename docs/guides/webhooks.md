---
title: Connect webhooks
agent: >-
  Register my HTTPS receiver for Hermitbox sandbox lifecycle events. Ask me for the receiver's URL
  and a new file path, in an existing private directory, for its signing secret. Set
  `HERMITBOX_API_URL`, `HERMITBOX_API_KEY`, `HERMITBOX_WEBHOOK_URL` and `HERMITBOX_WEBHOOK_FILE`
  privately, install `hermitbox` in a Node program, and run the page's block once. Never print the
  signing secret or copy the key into this chat; tell me only that it registered.
---

# Connect webhooks

Register an HTTPS endpoint for sandbox lifecycle events and save its signing secret to a private file.

1. Prepare your HTTPS receiver and choose a new file in an existing private directory for its signing secret.
2. Set `HERMITBOX_API_URL`, `HERMITBOX_API_KEY`, `HERMITBOX_WEBHOOK_URL` and `HERMITBOX_WEBHOOK_FILE` privately;
   install `hermitbox` in the Node program that registers the receiver.
3. Run this once. Keep the saved file private: the signing secret is returned only at registration.

```ts
import { writeFileSync } from 'node:fs'
import { Hermitbox } from 'hermitbox'

// The receiver and the secret's file come from the environment.
const receiver = process.env.HERMITBOX_WEBHOOK_URL
const file = process.env.HERMITBOX_WEBHOOK_FILE
if (!receiver || !file) {
  throw new Error('Set HERMITBOX_WEBHOOK_URL and HERMITBOX_WEBHOOK_FILE')
}

// Connect with HERMITBOX_API_URL and HERMITBOX_API_KEY from the environment.
const hb = new Hermitbox()

// Register the receiver for sandbox creation and deletion.
const hook = await hb.webhook({ url: receiver, kinds: ['created', 'deleted'] })

try {
  // Save the signing secret once, to a new private file.
  const saved = JSON.stringify({ id: hook.id, secret: hook.secret }) + '\n'
  writeFileSync(file, saved, { mode: 0o600, flag: 'wx' })
} catch (error) {
  // Without the saved secret the registration is useless, so remove it.
  await hook.delete()
  throw error
}

console.log('Webhook registered')
```

The file is created without overwriting an existing path; the block never prints the secret.

## What your receiver gets

- **Kinds:** `created`, `running`, `sleeping`, `woken`, `resting`, `deleted`, `failed`,
  `ttl_expired` and `idle_slept`. Register only the ones you need.
- **Payload:** `{id, event, sandboxId, at}`. It never carries the sandbox's environment, metadata
  or secret values.
- **Signature:** verify `hermitbox-signature` (`v1=` and a lowercase hex HMAC-SHA256 with the saved
  secret) over `hermitbox-timestamp`, a dot and the exact received bytes. Compare in constant time,
  reject stale timestamps and deduplicate `hermitbox-id` across retries.
- **Deadline and retries:** each attempt has ten seconds. Return 2xx once you have durably accepted
  the event; otherwise it is retried after one, two, four and eight minutes, five attempts in all,
  then kept as a dead letter (`hermitbox webhook deadletters <webhook-id>`).

[Lifecycle webhooks](../reference/api.md#lifecycle-webhooks) has the full receiver contract.

Private destinations need the host's allowlist; a caller cannot relax it. Events still reflect
the selected [tier's lifecycle limits](../reference/tiers.md).
