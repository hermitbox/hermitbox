// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Shared runner for coding-agent end-to-end tests: starts each named agent through `hermitbox
 * create`, verifies it reaches its interactive first prompt without logging secrets, and checks
 * that its sandbox and process are running on the expected tier.
 *
 * Not for selecting which agents belong to which shard (`coding-agents-{1..4}.e2e.test.ts`).
 */
import { expect, test } from 'bun:test'
import { agents } from 'hermitbox/coding-agents'
import { agentDeployment } from '../../control/e2e/agent-context.ts'
import { ready } from '../../control/e2e/deployment.ts'
import { MINUTE_MS } from '../../control/src/durations.ts'
import { defaultAllowedImages } from '../src/up-images.ts'

export interface CodingAgentSession {
  name: string
  tier: 'container' | 'process'
}

const prompts = new Map<string, RegExp | readonly string[]>([
  ['claude', ['welcome', 'choose', 'theme', 'colorblind']],
  [
    'codex',
    /sign in with|sign in to|how would you like to authenticate|trust the contents|select.*model/i,
  ],
  [
    'opencode',
    /ask anything|connect a provider|select.*provider|what are we building/i,
  ],
  [
    'gemini',
    /auth method|login with google|sign in|trust (?:the files in )?this folder/i,
  ],
  ['aider', /openrouter|which model|api key to use|would you like|aider[ >]/i],
  [
    'goose',
    /share anonymous usage data to help improve goose|configure.*provider|choose.*provider|goose[❯>]/i,
  ],
  ['amp', /authenticate|sign in|log in|login to amp|what would you like/i],
  ['pi', /select.*provider|no models available|type a message|\/login/i],
  ['qwen', /connect a provider[\s\S]*connect with an api key/i],
  ['copilot', /sign in|log in|trust.*folder|login to github/i],
  ['vibe', ['welcome', 'mistral', 'vibe', 'enter', 'continue']],
  ['cline', /connect a model provider|sign in with cline/i],
  ['kilo', /ask anything/i],
  ['auggie', /login to continue[\s\S]*enter to open your browser/i],
  ['droid', /login with your factory account/i],
  ['continue', /enter your anthropic api key/i],
  ['openhands', ['agent settings', 'settings mode', 'basic', 'save', 'cancel']],
  ['crush', /choose a provider and model/i],
  ['cursor', /press any key to log in/i],
])

// Account selection menus accept navigation before the user chooses to sign in.
const menuKeys = new Map([
  ['claude', '\x1b[B'],
  ['codex', ''],
  ['gemini', '\x1b[B'],
  ['goose', '\x1b[B'],
  ['qwen', '\x1b[B'],
  ['copilot', '\x1b[B'],
  ['vibe', ''],
  ['cline', '\x1b[B'],
  ['auggie', ''],
  // Amp asks whether to sign in and exits on any answer but yes.
  ['amp', ''],
  ['droid', '\x1b[B'],
  ['continue', ''],
  ['openhands', '\t'],
  ['crush', '\x1b[B'],
  ['cursor', ''],
])

export const CODING_AGENT_GROUPS: readonly (readonly CodingAgentSession[])[] = [
  [
    { name: 'claude', tier: 'container' },
    { name: 'codex', tier: 'container' },
    { name: 'codex', tier: 'process' },
    { name: 'opencode', tier: 'container' },
    { name: 'gemini', tier: 'container' },
  ],
  [
    { name: 'aider', tier: 'container' },
    { name: 'goose', tier: 'container' },
    { name: 'amp', tier: 'container' },
    { name: 'pi', tier: 'container' },
    { name: 'qwen', tier: 'container' },
  ],
  [
    { name: 'copilot', tier: 'container' },
    { name: 'vibe', tier: 'container' },
    { name: 'cline', tier: 'container' },
    { name: 'kilo', tier: 'container' },
    { name: 'auggie', tier: 'container' },
  ],
  [
    { name: 'droid', tier: 'container' },
    { name: 'continue', tier: 'container' },
    { name: 'openhands', tier: 'container' },
    { name: 'crush', tier: 'container' },
    { name: 'cursor', tier: 'container' },
  ],
]

export function registerCodingAgentTests(
  sessions: readonly CodingAgentSession[],
) {
  for (const { name, tier } of sessions) {
    const recipe = agents.get(name)
    if (!recipe) throw new Error(`Missing recipe for ${name}`)
    test(
      `coding agent ${name} starts on ${tier} and reaches its first prompt`,
      async () => {
        if (!ready)
          throw new Error(
            'Coding agent acceptance requires the real CI deployment',
          )
        const prompt = prompts.get(name)
        if (!prompt)
          throw new Error(`Missing acceptance definition for ${name}`)
        const c = await agentDeployment(tier, {
          allowedImages: defaultAllowedImages(false),
        })
        const child = Bun.spawn(
          [process.execPath, 'cli/src/main.ts', 'create', name],
          {
            env: c.d.env,
            stdin: 'pipe',
            stdout: 'pipe',
            stderr: 'pipe',
          },
        )
        const deadline = setTimeout(() => child.kill(), 14 * MINUTE_MS)
        let diagnostic = ''
        const errors = (async () => {
          const decoder = new TextDecoder()
          for await (const chunk of child.stderr)
            diagnostic = (
              diagnostic + decoder.decode(chunk, { stream: true })
            ).slice(-4096)
        })()
        try {
          let screen = ''
          let interacted = false
          let reached = false
          const decoder = new TextDecoder()
          for await (const chunk of child.stdout) {
            const bytes = decoder.decode(chunk, { stream: true })
            if (bytes.includes('\x1b[6n')) child.stdin.write('\x1b[1;1R')
            // Session text may contain a one-time sign-in link. Inspect it only in memory.
            screen = (screen + bytes).slice(-16 * 1024)
            if (interacted && Bun.stripANSI(bytes).trim()) {
              reached = true
              break
            }
            const text = Bun.stripANSI(screen).toLowerCase()
            const atPrompt =
              prompt instanceof RegExp
                ? prompt.test(text)
                : prompt.every((word) => text.includes(word))
            if (!interacted && atPrompt) {
              // Move through a menu or type one character without submitting a prompt.
              const key = menuKeys.get(name) ?? 'x'
              // Leave credential fields and browser sign-in prompts untouched. The live process is checked below.
              if (!key) {
                reached = true
                break
              }
              child.stdin.write(key)
              interacted = true
            }
          }
          if (!reached) {
            await errors
            // Before attachment the CLI has only template and placement diagnostics. Terminal output stays private.
            throw new Error(
              `${name} did not reach its prompt. ${diagnostic.slice(-1000)}`,
            )
          }
          const [box] = await c.sdk.sandboxes({
            labels: { 'hermitbox.coding-agent': recipe.bin },
          })
          expect(box?.state).toBe('running')
          expect(box?.isolation).toBe(tier)
          const processId =
            /Reattach this terminal with .* --process ([a-f0-9-]+)/.exec(
              diagnostic,
            )?.[1]
          expect(processId).toBeString()
          const latest = await box?.processes()
          expect(
            latest?.some((p) => p.id === processId && p.view.running),
          ).toBe(true)
          console.log(`agent=${name} reached_prompt=true tier=${tier}`)
        } finally {
          clearTimeout(deadline)
          child.kill()
          await child.exited
          await errors
          await c.close()
        }
      },
      16 * MINUTE_MS,
    )
  }
}
