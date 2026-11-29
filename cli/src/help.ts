// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: AGPL-3.0-only

/** Help text for the hermitbox binary, and the check that answers `-h`, `--help` and `help` before
 * any command runs, so asking for help never starts, stops, installs or reads credentials. Not for
 * the commands' own behaviour or their error messages. */

const docs = 'https://docs.hermitbox.dev'

type Page = {
  summary: string
  usage: string[]
  sections: [string, [string, string][]][]
  examples: string[]
}

const root: Page = {
  summary: 'Hermitbox runs sandboxes on Linux hosts you own.',
  usage: ['hermitbox <command> [options]'],
  sections: [
    [
      'Sandboxes',
      [
        ['run', 'Create a sandbox, run one command in it, and delete it'],
        [
          'sandbox',
          'Create and manage sandboxes: exec, sleep, wake, snapshot, fork, delete',
        ],
        ['create', 'Start a coding agent in a new sandbox'],
        ['connect', "Reattach to a coding agent's session in a sandbox"],
        ['fork', 'Copy a sandbox through a snapshot and start the copy'],
        [
          'template',
          'List, create or build templates (alias: templates, to list)',
        ],
      ],
    ],
    [
      'Agents and integrations',
      [
        [
          'mcp',
          'Run the MCP server over stdio, or over loopback HTTP with --http',
        ],
        ['webhook', 'Create, list and delete webhook endpoints'],
      ],
    ],
    [
      'Host and fleet',
      [
        ['up', 'Install or start Hermitbox on this host'],
        [
          'down',
          'Stop Hermitbox on this host (--purge also removes its files)',
        ],
        ['upgrade', 'Upgrade Hermitbox to the newest signed release'],
        ['doctor', 'Check this host, the fleet or a metrics endpoint'],
        ['node', 'Join this host to a fleet, or manage fleet nodes'],
        ['key', 'Create or revoke API keys'],
        ['project', 'Create and manage projects'],
        ['config', 'Print saved client configuration (config key)'],
      ],
    ],
    [
      'Global options',
      [
        ['-h, --help', 'Show help for Hermitbox or a command'],
        ['--version', 'Print the version'],
      ],
    ],
  ],
  examples: [
    'hermitbox run -- echo hello',
    'hermitbox run --isolation container --image alpine:3.22 -- cat /etc/alpine-release',
    'hermitbox doctor',
  ],
}

const pages: Record<string, Page> = {
  run: {
    summary: 'Create a sandbox, run one command in it, and delete it.',
    usage: ['hermitbox run [options] -- <command...>'],
    sections: [
      [
        'Options',
        [
          [
            '--isolation <tier>',
            'process, wasm, container, gvisor or vm; left out, the host chooses',
          ],
          [
            '--image <image>',
            'The image to start from (needed for container, gvisor and vm)',
          ],
          [
            '--snapshot',
            'Keep a snapshot of the sandbox after the command, and print its id',
          ],
          ['--timeout <duration>', 'Stop the command after this long'],
        ],
      ],
    ],
    examples: [
      'hermitbox run -- echo hello',
      'hermitbox run --isolation vm --image alpine:3.22 -- uname -r',
    ],
  },
  sandbox: {
    summary: 'Create and manage sandboxes.',
    usage: ['hermitbox sandbox <verb> [<sandbox-id>] [options]'],
    sections: [
      [
        'Verbs',
        [
          [
            'create',
            'Create a sandbox (--image, --isolation, --name, --labels, --ttl, --idle)',
          ],
          ['ls', 'List sandboxes (--state, --labels)'],
          ['get', "Show a sandbox's record"],
          [
            'exec',
            'Run a command in a sandbox: exec <sandbox-id> -- <command...>',
          ],
          ['python', 'Run Python code in a sandbox'],
          ['ssh, terminal', 'Open a shell in a sandbox'],
          ['cp', 'Copy files into or out of a sandbox'],
          [
            'logs, events, top, why',
            "Read a sandbox's logs, events, measurements and decisions",
          ],
          ['start, stop, sleep, wake, rest', 'Change whether a sandbox runs'],
          ['snapshot, fork', 'Snapshot a sandbox, or fork a copy from it'],
          [
            'expose, unexpose, endpoints',
            "Publish, withdraw or list a sandbox's ports",
          ],
          ['network', "Change a sandbox's network"],
          ['mcp-url', "Print a sandbox's own MCP URL"],
          ['rm', 'Delete a sandbox'],
        ],
      ],
    ],
    examples: [
      'hermitbox sandbox create --image alpine:3.22',
      'hermitbox sandbox exec <sandbox-id> -- ls /',
      'hermitbox sandbox sleep <sandbox-id>',
    ],
  },
  create: {
    summary: 'Start a coding agent in a new sandbox and attach to it.',
    usage: [
      'hermitbox create <agent> [--env <name>]',
      'hermitbox create npm:<package>@<version> --bin <name>',
      'hermitbox create pip:<package>==<version> --bin <name>',
      'hermitbox create <https-url> --bin <name> --sha256 <digest>',
      'hermitbox create --list',
    ],
    sections: [
      [
        'Options',
        [
          [
            '--env <name>',
            'Pass this environment variable, by name, into the sandbox',
          ],
          [
            '--bin <name>',
            'The program to start, for a package or an HTTPS release',
          ],
          ['--sha256 <digest>', "The HTTPS release's SHA-256 digest"],
          ['--list', 'List the agents Hermitbox knows'],
        ],
      ],
    ],
    examples: [
      'hermitbox create --list',
      'hermitbox create claude --env ANTHROPIC_API_KEY',
    ],
  },
  connect: {
    summary: "Reattach to a coding agent's session in a sandbox.",
    usage: ['hermitbox connect <sandbox-id> [--process <process-id>]'],
    sections: [
      ['Options', [['--process <process-id>', 'The session to reattach to']]],
    ],
    examples: ['hermitbox connect <sandbox-id>'],
  },
  fork: {
    summary: 'Snapshot a sandbox and start a copy of it.',
    usage: ['hermitbox fork <sandbox-id>'],
    sections: [],
    examples: ['hermitbox fork <sandbox-id>'],
  },
  template: {
    summary: 'List, create or build templates.',
    usage: [
      'hermitbox template ls',
      'hermitbox template create sandbox-agent [--image <image>]',
      'hermitbox template from <repo> [--image <digest>] [--port <port>] [--install <command>] [--start <command>]',
    ],
    sections: [],
    examples: ['hermitbox template ls'],
  },
  mcp: {
    summary:
      'Run the Hermitbox MCP server for an agent, with the saved credentials.',
    usage: ['hermitbox mcp', 'hermitbox mcp --http <port>'],
    sections: [
      [
        'Options',
        [
          [
            '--http <port>',
            'Listen on http://127.0.0.1:<port>/mcp instead of stdio',
          ],
        ],
      ],
    ],
    examples: ['hermitbox mcp', 'hermitbox mcp --http 8765'],
  },
  webhook: {
    summary: 'Create, list and delete webhook endpoints.',
    usage: ['hermitbox webhook <create|ls|rm|deadletters> [options]'],
    sections: [
      [
        'Options',
        [['--kinds <kinds>', 'The event kinds an endpoint receives']],
      ],
    ],
    examples: ['hermitbox webhook ls'],
  },
  up: {
    summary:
      'Install or start Hermitbox on this host, with the preset this host fits.',
    usage: ['hermitbox up [--preset <preset>] [--check]'],
    sections: [
      [
        'Options',
        [
          [
            '--preset <preset>',
            'Overrule the detected preset (user, container, server or node)',
          ],
          ['--check', 'Check this host for the preset, without installing'],
        ],
      ],
    ],
    examples: ['hermitbox up', 'hermitbox up --check'],
  },
  down: {
    summary: 'Stop Hermitbox on this host.',
    usage: ['hermitbox down [--preset <preset>] [--purge]'],
    sections: [
      [
        'Options',
        [
          [
            '--preset <preset>',
            'Overrule the detected preset (user or container)',
          ],
          [
            '--purge',
            "Also delete Hermitbox's files and sandboxes on this host",
          ],
        ],
      ],
    ],
    examples: ['hermitbox down'],
  },
  upgrade: {
    summary: 'Upgrade Hermitbox on this host to the newest signed release.',
    usage: ['hermitbox upgrade [--preset <preset>]'],
    sections: [],
    examples: ['hermitbox upgrade'],
  },
  doctor: {
    summary:
      'Check this host, the fleet or a metrics endpoint, and say what each tier needs.',
    usage: ['hermitbox doctor [--fleet | --metrics <url>] [--json]'],
    sections: [
      [
        'Options',
        [
          ['--fleet', "Check the fleet's nodes instead of this host"],
          ['--metrics <url>', 'Check a Prometheus metrics endpoint'],
          ['--json', 'Print the result as JSON'],
        ],
      ],
    ],
    examples: ['hermitbox doctor', 'hermitbox doctor --json'],
  },
  node: {
    summary:
      'Join this host to a fleet, or manage fleet nodes (operator token).',
    usage: [
      'hermitbox node join',
      'hermitbox node <ls|get|summary|events|drain|undrain|retire|release|lost|reinstate|clear-quarantine> [<node-id>]',
      'hermitbox node shapes <region> --provider <name>',
      'hermitbox node acquire <region> --provider <name> --shape <name>',
    ],
    sections: [],
    examples: ['hermitbox node ls'],
  },
  key: {
    summary: 'Create or revoke API keys (operator token).',
    usage: [
      'hermitbox key create --project <project> [--name <name>]',
      'hermitbox key revoke <key-id>',
    ],
    sections: [],
    examples: ['hermitbox key create --project default'],
  },
  project: {
    summary: 'Create and manage projects (operator token).',
    usage: [
      'hermitbox project <create|set|freeze|unfreeze|rm> [<project>] [options]',
    ],
    sections: [],
    examples: ['hermitbox project create --name staging'],
  },
  config: {
    summary: 'Print saved client configuration.',
    usage: ['hermitbox config key'],
    sections: [],
    examples: ['hermitbox config key'],
  },
}
pages.templates = pages.template as Page

function render(page: Page, name?: string) {
  const width = Math.max(
    0,
    ...page.sections.flatMap(([, rows]) => rows.map(([left]) => left.length)),
  )
  const lines = [
    page.summary,
    '',
    'Usage:',
    ...page.usage.map((line) => `  ${line}`),
  ]
  for (const [title, rows] of page.sections)
    lines.push(
      '',
      `${title}:`,
      ...rows.map(([left, right]) => `  ${left.padEnd(width)}  ${right}`),
    )
  lines.push('', 'Examples:', ...page.examples.map((line) => `  ${line}`), '')
  lines.push(
    name
      ? `Docs: ${docs}`
      : `Run 'hermitbox <command> --help' for details. Docs: ${docs}`,
  )
  return lines.join('\n')
}

const asksHelp = (word: string | undefined) =>
  word === '-h' || word === '--help'

/** The help to print for these arguments, or undefined when they ask for none. A `--` ends the
 * search, so `run -- grep --help` runs grep. */
export function helpFor(argv: string[]): string | undefined {
  const [group, ...args] = argv
  if (group === undefined || asksHelp(group)) return render(root)
  if (group === 'help') {
    const page = args[0] === undefined ? undefined : pages[args[0]]
    return page ? render(page, args[0]) : render(root)
  }
  const end = args.indexOf('--')
  if (!(end < 0 ? args : args.slice(0, end)).some(asksHelp)) return undefined
  const page = pages[group]
  return page ? render(page, group) : render(root)
}
