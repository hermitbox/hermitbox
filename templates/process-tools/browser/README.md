# Process browser adapter

Exposes headless Chromium over an abstract Unix socket for process-tier sandboxes. The adapter
maps each authorized client to its own browser-target session and preserves upstream errors.

Puppeteer Core owns Chromium's debugging-pipe framing, CDP IDs and sessions; ws owns WebSocket
framing. Chromium's sandbox is mandatory, and the host installs the browser-only policy and private
proc namespace before this program starts.

Parts (`browser/`):

- `package.json`, `package-lock.json`: reviewed integrity-pinned external programs.
- `bridge.mjs`: browser-target sessions over the maintained CDP connection.
- `start.mjs`: pipe launch, expiring discovery/proxy and private screenshots.
- `smoke.mjs`: real screenshots, CDP expiry and observed renderer confinement.
- `protocol.json`: the private screenshot route/header shared with the Rust Unix client.

`protocol.json` owns the private screenshot route/header for both the maintained
broker adapter and the Rust Unix client. It changes no public browser URL or CDP
message. The process launcher requires the browser's sandbox inside private
namespaces and never accepts `--no-sandbox`.

See [native tools](../../../docs/guides/browser-and-desktop.md) for the browser tool and its host policy.
