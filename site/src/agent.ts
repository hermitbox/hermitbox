// SPDX-License-Identifier: AGPL-3.0-only
/** The agent panel's words and art for every docs page: the install line, the copy-prompt and the
 * agents in the design system's order, each linked to its section of the agents page. The pixel
 * art is the design system's own, copied verbatim (version 1795921795-7d11). Not for the steps
 * themselves, which docs/get-started/agents.md holds as canonical Markdown. */

export const installLine = 'curl -fsSL https://hbx.sh | sh'
export const promptLabel = 'Install Hermitbox and set it up for me'
export const prompt = [
  'Install Hermitbox on this machine and connect yourself to it.',
  'Run `curl -fsSL https://hbx.sh | sh` as my ordinary user, never with sudo.',
  'Then add `hermitbox mcp` to your MCP settings by its absolute path (~/.local/bin/hermitbox).',
  'It reads the credentials the installer saved, so never copy a key into a config file or this chat.',
  'For anything else, follow https://docs.hermitbox.dev/llms.txt.',
  'Prove it works: create a sandbox, run `echo hello` in it, show me the output, then delete it.',
].join('\n')
/** Each agent's section of the agents page, its name and the word before it. ChatGPT has nothing
 * to add yet (docs/integrations/chatgpt.md), so its link says so instead of "add to". */
export const agents = [
  ['claude', 'Claude', 'add to'],
  ['cursor', 'Cursor', 'add to'],
  ['vs-code', 'VS Code', 'add to'],
  ['codex', 'Codex', 'add to'],
  ['chatgpt', 'ChatGPT', 'not yet'],
] as const
export const art = {
  logo: '<svg viewBox="0 0 79 12" height="24" width="158" style="height:24px;width:158px" shape-rendering="crispEdges" aria-hidden="true"><path fill="#0b1150" d="M0 0h13v1h-13zM0 1h1v1h-1zM5 1h1v1h-1zM7 1h1v1h-1zM12 1h1v1h-1zM0 2h1v1h-1zM12 2h1v1h-1zM0 3h1v1h-1zM12 3h1v1h-1zM0 4h1v1h-1zM6 4h8v1h-8zM0 5h1v1h-1zM5 5h1v1h-1zM13 5h1v1h-1zM0 6h1v1h-1zM5 6h1v1h-1zM8 6h1v1h-1zM11 6h1v1h-1zM13 6h3v1h-3zM0 7h1v1h-1zM5 7h1v1h-1zM12 7h1v1h-1zM15 7h1v1h-1zM0 8h1v1h-1zM5 8h1v1h-1zM15 8h1v1h-1zM0 9h1v1h-1zM5 9h1v1h-1zM14 9h1v1h-1zM0 10h1v1h-1zM5 10h1v1h-1zM12 10h3v1h-3zM0 11h7v1h-7zM8 11h1v1h-1zM10 11h1v1h-1zM12 11h1v1h-1z"/><path fill="#ffb75a" d="M1 1h4v1h-4zM8 1h4v1h-4z"/><path fill="#c0620a" d="M6 1h1v1h-1zM1 10h4v1h-4z"/><path fill="#f58f1f" d="M1 2h11v1h-11zM1 3h1v1h-1zM5 3h7v1h-7zM1 4h1v1h-1zM5 4h1v1h-1zM1 5h4v1h-4zM1 6h4v1h-4zM1 7h4v1h-4zM1 8h4v1h-4zM1 9h4v1h-4z"/><path fill="#fff5d6" d="M2 3h3v1h-3zM2 4h3v1h-3z"/><path fill="#1a1f5c" d="M6 5h1v1h-1zM9 5h1v1h-1zM12 5h1v1h-1zM6 6h1v1h-1zM9 6h1v1h-1zM12 6h1v1h-1z"/><path fill="#ffffff" d="M7 5h2v1h-2zM10 5h2v1h-2zM7 6h1v1h-1zM10 6h1v1h-1z"/><path fill="#ff4a26" d="M6 7h6v1h-6zM6 8h6v1h-6zM6 9h6v1h-6z"/><path fill="#9440ff" d="M13 7h2v1h-2zM12 8h3v1h-3zM12 9h2v1h-2z"/><path fill="#c62a0b" d="M6 10h6v1h-6zM7 11h1v1h-1zM9 11h1v1h-1zM11 11h1v1h-1z"/><path fill="currentColor" d="M19 1h2v1h-2zM59 1h2v1h-2zM19 2h2v1h-2zM50 2h2v1h-2zM54 2h2v1h-2zM59 2h2v1h-2zM19 3h2v1h-2zM54 3h2v1h-2zM59 3h2v1h-2zM19 4h5v1h-5zM27 4h4v1h-4zM33 4h2v1h-2zM36 4h2v1h-2zM39 4h5v1h-5zM45 4h3v1h-3zM50 4h2v1h-2zM53 4h5v1h-5zM59 4h5v1h-5zM67 4h4v1h-4zM73 4h2v1h-2zM77 4h2v1h-2zM19 5h3v1h-3zM23 5h2v1h-2zM26 5h2v1h-2zM30 5h2v1h-2zM33 5h5v1h-5zM39 5h3v1h-3zM43 5h3v1h-3zM47 5h2v1h-2zM50 5h2v1h-2zM54 5h2v1h-2zM59 5h2v1h-2zM63 5h2v1h-2zM66 5h2v1h-2zM70 5h2v1h-2zM73 5h2v1h-2zM77 5h2v1h-2zM19 6h2v1h-2zM23 6h2v1h-2zM26 6h6v1h-6zM33 6h3v1h-3zM39 6h2v1h-2zM43 6h2v1h-2zM47 6h2v1h-2zM50 6h2v1h-2zM54 6h2v1h-2zM59 6h2v1h-2zM63 6h2v1h-2zM66 6h2v1h-2zM70 6h2v1h-2zM74 6h4v1h-4zM19 7h2v1h-2zM23 7h2v1h-2zM26 7h2v1h-2zM33 7h2v1h-2zM39 7h2v1h-2zM43 7h2v1h-2zM47 7h2v1h-2zM50 7h2v1h-2zM54 7h2v1h-2zM59 7h2v1h-2zM63 7h2v1h-2zM66 7h2v1h-2zM70 7h2v1h-2zM75 7h2v1h-2zM19 8h2v1h-2zM23 8h2v1h-2zM26 8h2v1h-2zM33 8h2v1h-2zM39 8h2v1h-2zM43 8h2v1h-2zM47 8h2v1h-2zM50 8h2v1h-2zM54 8h2v1h-2zM59 8h2v1h-2zM63 8h2v1h-2zM66 8h2v1h-2zM70 8h2v1h-2zM74 8h4v1h-4zM19 9h2v1h-2zM23 9h2v1h-2zM26 9h2v1h-2zM30 9h2v1h-2zM33 9h2v1h-2zM39 9h2v1h-2zM43 9h2v1h-2zM47 9h2v1h-2zM50 9h2v1h-2zM54 9h2v1h-2zM59 9h2v1h-2zM63 9h2v1h-2zM66 9h2v1h-2zM70 9h2v1h-2zM73 9h2v1h-2zM77 9h2v1h-2zM19 10h2v1h-2zM23 10h2v1h-2zM27 10h4v1h-4zM33 10h2v1h-2zM39 10h2v1h-2zM43 10h2v1h-2zM47 10h2v1h-2zM50 10h2v1h-2zM55 10h3v1h-3zM59 10h5v1h-5zM67 10h4v1h-4zM73 10h2v1h-2zM77 10h2v1h-2z"/></svg>',
  copy: '<svg class="hb-icon" width="12" height="12" viewBox="0 0 12 12" shape-rendering="crispEdges" aria-hidden="true"><path fill="currentColor" d="M4 1h7v1h-7zM4 2h1v1h-1zM10 2h1v1h-1zM1 3h7v1h-7zM10 3h1v1h-1zM1 4h1v1h-1zM7 4h1v1h-1zM10 4h1v1h-1zM1 5h1v1h-1zM7 5h1v1h-1zM10 5h1v1h-1zM1 6h1v1h-1zM7 6h4v1h-4zM1 7h1v1h-1zM7 7h1v1h-1zM1 8h1v1h-1zM7 8h1v1h-1zM1 9h7v1h-7z"/></svg>',
  plug: '<svg class="hb-icon" width="12" height="12" viewBox="0 0 12 12" shape-rendering="crispEdges" aria-hidden="true"><path fill="currentColor" d="M3 1h1v1h-1zM8 1h1v1h-1zM3 2h1v1h-1zM8 2h1v1h-1zM2 3h8v1h-8zM2 4h8v1h-8zM2 5h8v1h-8zM3 6h6v1h-6zM4 7h4v1h-4zM5 8h2v1h-2zM5 9h2v1h-2zM5 10h2v1h-2z"/></svg>',
} as const
