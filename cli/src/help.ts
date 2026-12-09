// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: AGPL-3.0-only

/** Help text for the hermitbox binary, and the check that answers `-h`, `--help` and `help` before
 * any command runs, so asking for help never starts, stops, installs or reads credentials. Each
 * row is `<left>  <right>`, split at the first run of two or more spaces. `test/help.test.ts` holds
 * every page to the flags and verbs its parser's lists name. Not for the commands' own behaviour or
 * their error messages. */
import { MINUTE_MS, SECOND_MS } from '../../control/src/durations.ts'
import { JOIN_TOKEN_ENV } from '../../control/src/join-token.ts'
import { SANDBOX_AGENT_TEMPLATE } from '../../integrations/rivet/src/template.ts'
import { SDK_DEFAULTS } from '../../sdk/typescript/src/generated/defaults.ts'
import { paint, type Style } from './brand.ts'
import { BUILTIN_TEMPLATES } from './builtin-template.ts'
import { DB_GUARANTEE, IDLE_MS, PERMISSION, WORKER_NAME } from './db-verbs.ts'
import { GIT_VERBS } from './sandbox-field.ts'
import { LOCAL_PRESETS, PRESETS } from './up-preset.ts'
import { DEFAULT_KINDS } from './webhook.ts'

const docs = 'https://docs.hermitbox.dev'

type Page = {
  summary: string
  usage: string[]
  sections: [string, string[]][]
  examples: string[]
}

const or = (values: readonly string[]) =>
  `${values.slice(0, -1).join(', ')} or ${values.at(-1)}`
const timeout = `${SDK_DEFAULTS.runTimeoutSeconds}s`

const publicEnvironment: [string, string[]] = [
  'Environment',
  [
    'HERMITBOX_API_URL  The API to use (default: the one hermitbox up saved)',
    'HERMITBOX_API_KEY  The project key to use (default: the one hermitbox up saved)',
    'HERMITBOX_HTTP_DIAGNOSTICS=1  Print each HTTP request and answer to stderr as JSON',
  ],
]
const operatorEnvironment: [string, string[]] = [
  'Environment',
  [
    "HERMITBOX_OPERATOR_TOKEN  The operator token (default: your running hermitbox up's; otherwise required)",
    "HERMITBOX_OPERATOR_API  The operator API (default: your running hermitbox up's, else this host's)",
  ],
]
const durations =
  'A <duration> is seconds, or a number followed by s, m, h or d (90, 30s, 15m, 2h).'

const requestOptions = [
  '--image <image>  The image to start from (needed for container, gvisor and vm)',
  '--isolation <tier>  process, wasm, container, gvisor or vm; left out, the host chooses',
  '--name <name>  A name unique in the project',
  '--labels <json>  Labels, as a JSON object of strings',
  '--metadata <json>  Metadata, as a JSON object',
  '--env <json>  Environment variables, as a JSON object of strings',
  '--workdir <dir>  The working directory, an absolute path',
  '--user <uid>  The numeric user to run as (container, gvisor and vm)',
  '--units <units>  Its size in units (default: 1)',
  '--ttl <duration>  Delete it after this long',
  '--idle <duration>  Let it sleep after this long without activity',
  '--auto-delete  Delete it when it goes idle instead of sleeping (needs --idle)',
  '--network <mode>  internet or none (default: internet)',
  `--spare-ports <count>  Host ports to reserve for later exposure (default: ${SDK_DEFAULTS.sparePorts})`,
  '--egress <json>  Outbound hosts, as {"allow": [...], "deny": [...]}',
  '--package <package>  wasm: a package to install, by registry name; repeat for each',
  '--stopped  Create it without starting it',
  '--from-snapshot <snapshot-id>  Start from a snapshot; the other options are ignored',
  '--spec <file>  Read the whole request from a JSON file; the other options are ignored. "postgres": "<name>" names a hermitbox db database for the sandbox',
]

const root: Page = {
  summary: 'Hermitbox runs sandboxes on Linux hosts you own.',
  usage: ['hermitbox <command> [options]'],
  sections: [
    [
      'Sandboxes',
      [
        'run  Create a sandbox, run one command in it, and delete it',
        'sandbox  Create and manage sandboxes: exec, files, sleep, wake, snapshot, fork',
        'create  Start a coding agent in a new sandbox',
        "connect  Reattach to a coding agent's session in a sandbox",
        'fork  Copy a sandbox through a snapshot and start the copy',
        'template  List, create or build templates (alias: templates, to list)',
        'example  Write an example project into a directory (alias: examples, to list)',
        'db  Development Postgres databases: create, fork, sleep; each prints a DATABASE_URL',
      ],
    ],
    [
      'Agents and integrations',
      [
        'mcp  Run the MCP server over stdio, or over loopback HTTP with --http',
        'webhook  Create, list and delete webhook endpoints',
      ],
    ],
    [
      'Host and fleet',
      [
        'up  Install or start Hermitbox on this host',
        'down  Stop Hermitbox on this host (--purge also removes its files)',
        'deploy  Deploy Hermitbox control, edge and sandboxes to Cloudflare',
        'upgrade  Upgrade Hermitbox to the newest signed release',
        'doctor  Check this host, the fleet or a metrics endpoint',
        'node  Join this host to a fleet, or manage fleet nodes',
        'key  Create, list or revoke API keys',
        'project  Create and manage projects',
        'config  Print saved client configuration (config key)',
      ],
    ],
    [
      'Global options',
      [
        '-h, --help  Show help for Hermitbox or a command',
        '--version  Print the version',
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
          '--timeout <duration>  Stop the command after this long',
          "--stdin  Send this command's stdin to the command",
          '--snapshot  Keep the sandbox in a snapshot: make a resting sandbox from it, and print both IDs as JSON on stderr',
          '--snapshot-output <file>  With --snapshot, also write the snapshot ID to this file',
        ],
      ],
      ['Sandbox options', requestOptions],
      publicEnvironment,
    ],
    examples: [
      'hermitbox run -- echo hello',
      'hermitbox run --isolation vm --image alpine:3.22 -- uname -r',
      'hermitbox run --image alpine:3.22 --snapshot -- apk add git',
    ],
  },
  sandbox: {
    summary: 'Create and manage sandboxes.',
    usage: [
      'hermitbox sandbox create [options]',
      'hermitbox sandbox <verb> <sandbox-id> [<arguments>] [options]',
    ],
    sections: [
      [
        'Create and find',
        [
          'create [options]  Create a sandbox and print its record (options below)',
          'ls [--name <name>] [--state <state>] [--labels <json>]  List sandboxes',
          "get <sandbox-id>  Print a sandbox's record without waking it",
          'fork <snapshot-id> [--idempotency-key <key>]  Create a sandbox from a snapshot',
          'rm <sandbox-id>  Delete a sandbox',
        ],
      ],
      [
        'Run commands',
        [
          'exec <sandbox-id> [options] -- <command...>  Run a command, stream its output and exit with its code',
          'spawn <sandbox-id> [--stdin] [--expose <port>] -- <command...>  Start a background process and print it',
          'ps <sandbox-id>  List its processes',
          'kill-all <sandbox-id>  Stop every process in it',
          'wait-port <sandbox-id> <process-id> <port>  Wait until a process listens (--http, --path <path>)',
          'wait-log <sandbox-id> <process-id> <text>  Wait until a process logs this text',
          'wait-exit <sandbox-id> <process-id>  Wait until a process exits',
          'shell <sandbox-id> [--cwd <dir>] [--command <line>]  Run lines from stdin in one shell that keeps its state',
          'python [<sandbox-id>] [-c <code>] [--context <name>]  Run Python in a kernel; without an ID, in a new sandbox deleted after',
          'ssh <sandbox-id> [<command...>]  Open an SSH session through OpenSSH',
          'terminal [<sandbox-id>]  Open an interactive terminal; without an ID, in a new sandbox, kept',
          'browser <sandbox-id> [--engine chromium|lightpanda|kitesurf]  Open its headless browser and print the expiring CDP URL',
          'screenshot [<sandbox-id>] <url> [--engine chromium|kitesurf]  Write a page as its browser renders it, a PNG on stdout; without an ID, in a new sandbox deleted after',
        ],
      ],
      [
        'Files',
        [
          'cp <source> <destination>  Copy a file or directory; one side is <sandbox-id>:<path>',
          'sync <sandbox-id> <local-dir> <remote-dir>  Upload the files of a local directory that changed',
          'exists <sandbox-id> <path>  Print whether a path exists',
          'find <sandbox-id> [<glob>]  List the paths that match (default: **/*)',
          'grep <sandbox-id> <pattern> [--paths <paths>]  Search file contents (default: .)',
          'replace <sandbox-id> <text> <replacement> [--paths <paths>]  Replace text in files (default: .)',
          "chmod <sandbox-id> <mode> <path>  Set a path's mode, in octal",
          `git <sandbox-id> <git-verb>  Run git: ${or(GIT_VERBS)}`,
        ],
      ],
      [
        'Lifecycle',
        [
          'start, stop <sandbox-id>  Start or stop it',
          'sleep, wake <sandbox-id>  Put it to sleep, keeping its data, or wake it',
          'rest <sandbox-id>  Upload a snapshot of it, then free its host; wake restores it',
          'wait <sandbox-id> <state>  Wait until it reaches a state, such as running or sleeping',
          'snapshot <sandbox-id>  Snapshot it and print the snapshot',
          'keep-alive <sandbox-id> <duration>  Keep it awake for this long',
          'ttl <sandbox-id> <duration>  Delete it after this long',
          'idle <sandbox-id> <duration>  Let it sleep after this long without activity',
        ],
      ],
      [
        'Watch',
        [
          'logs <sandbox-id> [--follow] [--since <time>] [--tail <lines>]  Print its logs as JSON lines',
          'events <sandbox-id> [--follow] [--since <time>]  Print its events as JSON lines',
          'top <sandbox-id> [--once] [--since <time>]  Print its measurements as they come',
          'metrics <sandbox-id> [--since <time>]  Print its measurements',
          "why <sandbox-id>  Explain Hermitbox's decisions about it",
        ],
      ],
      [
        'Ports and network',
        [
          'expose <sandbox-id> <port>  Publish a port and print its endpoint',
          'unexpose <sandbox-id> <port>  Withdraw a published port',
          'endpoints <sandbox-id>  List its published ports',
          'network <sandbox-id> <internet|none>  Allow or cut off its outbound network',
          "mcp-url <sandbox-id>  Print the sandbox's own MCP URL",
        ],
      ],
      [
        'Create options',
        [
          ...requestOptions,
          '--idempotency-key <key>  Repeat the request safely with the same key',
        ],
      ],
      [
        'Command options',
        [
          '--timeout <duration>  exec: stop the command after this long',
          `--timeout <duration>  wait, wait-port, wait-log, wait-exit, spawn --expose: give up after this long (default: ${timeout})`,
          "--stdin  exec, spawn: send this command's stdin to the process",
          '--expose <port>  spawn: wait until the process listens on the port, then give it a URL and print it as url (--http, --path <path>)',
          '--idempotency-key <key>  exec: run it once for this key, however often it is sent',
        ],
      ],
      [
        'Git options',
        [
          '--path <path>  clone: the directory to clone into',
          '--branch <branch>  clone: the branch to check out',
          '--depth <depth>  clone: how many commits to fetch',
          '--token-env <name>  clone, push: read the token from this environment variable',
          '--remote-url <url>  push: the HTTPS URL to push to; a push with --token-env needs it',
          '--staged  diff: show staged changes',
          '--create  checkout: create the branch',
          '--author <author>  commit: the author, as "Name <email>"',
          '--limit <count>  log: how many commits to print',
        ],
      ],
      publicEnvironment,
    ],
    examples: [
      'hermitbox sandbox create --image alpine:3.22 --idle 15m',
      'hermitbox sandbox exec <sandbox-id> -- ls /',
      'hermitbox sandbox cp ./app <sandbox-id>:/data/app',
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
          '--env <name>  Pass this environment variable, by name, into the sandbox; repeat for more',
          '--bin <name>  The program to start, for a package or an HTTPS release',
          "--sha256 <digest>  The HTTPS release's SHA-256 digest",
          '--list  List the agents Hermitbox knows',
        ],
      ],
      publicEnvironment,
    ],
    examples: [
      'hermitbox create --list',
      'hermitbox create <agent> --env <name>',
      'hermitbox create npm:<package>@<version> --bin <name>',
    ],
  },
  connect: {
    summary: "Reattach to a coding agent's session in a sandbox.",
    usage: ['hermitbox connect <sandbox-id> [--process <process-id>]'],
    sections: [
      [
        'Options',
        [
          '--process <process-id>  The session to reattach to; left out, a new one starts',
        ],
      ],
      publicEnvironment,
    ],
    examples: [
      'hermitbox connect <sandbox-id>',
      'hermitbox connect <sandbox-id> --process <process-id>',
    ],
  },
  fork: {
    summary: 'Snapshot a sandbox and start a copy of it.',
    usage: ['hermitbox fork <sandbox-id>'],
    sections: [publicEnvironment],
    examples: ['hermitbox fork <sandbox-id>'],
  },
  template: {
    summary: 'List, create or build templates.',
    usage: [
      'hermitbox template ls',
      'hermitbox template create <name> [--image <image>]',
      'hermitbox template build -f <file>',
      'hermitbox template from <repo> [options]',
    ],
    sections: [
      [
        'Verbs',
        [
          'ls  List templates and their copies on each node',
          `create <name>  Create a built-in template: ${or([...BUILTIN_TEMPLATES, SANDBOX_AGENT_TEMPLATE])}, or a stack's name, such as nextjs`,
          'build -f <file>  Build the template a TypeScript file exports as its default',
          'from <repo>  Build a template from a Git repository and start a sandbox from it',
        ],
      ],
      [
        'Options',
        [
          '--image <image>  create: the image to start from. from: a digest-pinned runtime image',
          '-f <file>  build: the file to import',
          "--port <port>  from: the port the repository's preview listens on",
          '--install <command>  from: the command that installs its dependencies',
          '--start <command>  from: the command that serves its preview',
          '--units <units>  from: the size of its sandboxes, in units',
          '--check <command>  from: a shell command that succeeds once the preview is ready',
        ],
      ],
      publicEnvironment,
    ],
    examples: [
      'hermitbox template ls',
      'hermitbox template create python-interpreter',
      'hermitbox template from https://github.com/<owner>/<repo> --port 3000',
    ],
  },
  example: {
    summary:
      'List the examples, or write one into a directory as a project you can open and run.',
    usage: ['hermitbox example', 'hermitbox example <name> [<dir>]'],
    sections: [
      [
        'Arguments',
        [
          '<name>  The example to write; without it, list them with what each gives you',
          '<dir>  Where to write it, a new or empty directory (default: ./<name>)',
        ],
      ],
      [
        'About them',
        [
          "They are this release's, built into the CLI: writing one needs no daemon and no network.",
          "A file an example takes from elsewhere in Hermitbox's source is written under hermitbox/ in it.",
          'After writing it prints the commands from its README that run it.',
        ],
      ],
    ],
    examples: [
      'hermitbox examples',
      'hermitbox example postgres',
      'hermitbox example box ~/code/my-box',
    ],
  },
  mcp: {
    summary:
      'Run the Hermitbox MCP server for an agent, with the saved credentials.',
    usage: ['hermitbox mcp', 'hermitbox mcp --http <port>'],
    sections: [
      [
        'Options',
        [
          '--http <port>  Listen on http://127.0.0.1:<port>/mcp instead of stdio; each request needs the project key',
        ],
      ],
      publicEnvironment,
    ],
    examples: ['hermitbox mcp', 'hermitbox mcp --http 8765'],
  },
  webhook: {
    summary: 'Create, list and delete webhook endpoints.',
    usage: [
      'hermitbox webhook create <url> [--kinds <kinds>]',
      'hermitbox webhook ls',
      'hermitbox webhook rm <webhook-id>',
      'hermitbox webhook deadletters <webhook-id>',
    ],
    sections: [
      [
        'Verbs',
        [
          'create <url>  Create an endpoint and print its signing secret, once',
          'ls  List endpoints, without their secrets',
          'rm <webhook-id>  Delete an endpoint',
          'deadletters <webhook-id>  List the deliveries that ran out of retries',
        ],
      ],
      [
        'Options',
        [
          `--kinds <kinds>  create: comma-separated event kinds (default: ${DEFAULT_KINDS.join(',')})`,
        ],
      ],
      publicEnvironment,
    ],
    examples: [
      'hermitbox webhook create https://example.com/hooks --kinds created,sleeping,deleted',
      'hermitbox webhook ls',
    ],
  },
  up: {
    summary:
      'Install or start Hermitbox on this host, with the preset this host fits.',
    usage: ['hermitbox up [options]'],
    sections: [
      [
        'Options',
        [
          `--preset <preset>  Overrule the detected preset: ${or(PRESETS)}`,
          '--check  Check this host for the preset, without installing',
          '--domain <domain>  server: the DNS name sandboxes are served under (default: $HERMITBOX_DOMAIN, else localhost)',
          '--image [<image>]  Run the server from a container image (default: $HERMITBOX_IMAGE, else this release)',
          '--allow-image <prefix>  server: an image prefix nodes may start, repeated for each',
          '--from-dir <dir>  Install the release from this directory instead of downloading it',
        ],
      ],
      [
        'Environment',
        [
          `${JOIN_TOKEN_ENV}  node: the fleet join token`,
          'HERMITBOX_NODE_ALLOW_IMAGES  node: comma-separated image prefixes this node may start',
        ],
      ],
    ],
    examples: [
      'hermitbox up',
      'hermitbox up --check',
      'sudo hermitbox up --preset server --domain sandboxes.example.com',
    ],
  },
  down: {
    summary: 'Stop Hermitbox on this host.',
    usage: ['hermitbox down [--preset <preset>] [--purge]'],
    sections: [
      [
        'Options',
        [
          `--preset <preset>  Overrule the detected preset: ${or(LOCAL_PRESETS)}. On a server, stop its systemd units instead`,
          "--purge  Also delete Hermitbox's files and sandboxes on this host",
        ],
      ],
    ],
    examples: ['hermitbox down', 'hermitbox down --purge'],
  },
  deploy: {
    summary:
      'Deploy Hermitbox control, edge and Containers sandboxes to Cloudflare.',
    usage: ['hermitbox deploy cloudflare [options]'],
    sections: [
      [
        'Targets',
        [
          'cloudflare  Deploy control and edge on Workers and Durable Objects and sandboxes on Containers',
        ],
      ],
      [
        'Options',
        [
          '--name <worker-name>  Worker name and snapshot bucket prefix (default: hermitbox)',
          '--domain <hostname>  Custom domain for the API, edge and exposed sandbox ports',
          '--dockerfile <path>  Build a custom sandbox image from this Dockerfile',
          '--dir <path>  Directory where the Wrangler project and state live',
          '--check  Print what deploy would set up without changing anything',
          '--no-save-config  Do not save the API URL and key in the local client config',
        ],
      ],
      [
        'Environment',
        [
          'CLOUDFLARE_API_TOKEN  Optional API token for unattended deploys; when unset, wrangler signs in',
        ],
      ],
    ],
    examples: [
      'hermitbox deploy cloudflare',
      'hermitbox deploy cloudflare --check',
      'hermitbox deploy cloudflare --name my-sandboxes --domain sandboxes.example.com',
    ],
  },
  upgrade: {
    summary: 'Upgrade Hermitbox on this host to the newest signed release.',
    usage: [
      'hermitbox upgrade [--preset <preset>] [--from-dir <dir>] [--channel <stable|nightly>]',
    ],
    sections: [
      [
        'Options',
        [
          `--preset <preset>  Overrule the detected preset: ${or(LOCAL_PRESETS)}. On a server, run sudo hermitbox up --preset server instead`,
          '--from-dir <dir>  Upgrade from the release in this directory instead of downloading it',
          '--channel <channel>  Release channel: stable or nightly (defaults to the installed channel)',
        ],
      ],
    ],
    examples: [
      'hermitbox upgrade',
      'hermitbox upgrade --channel nightly',
      'hermitbox upgrade --channel stable',
      'hermitbox upgrade --from-dir ./release',
    ],
  },
  doctor: {
    summary:
      'Check this host, the fleet or a metrics endpoint, and say what each tier needs.',
    usage: [
      'hermitbox doctor [--fleet | --metrics <url>] [--json | --verbose | --fix]',
    ],
    sections: [
      [
        'Options',
        [
          "--fleet  Check the fleet's measurements instead of this host (needs $HERMITBOX_OPERATOR_TOKEN)",
          '--metrics <url>  Check a Prometheus metrics endpoint',
          '--json  Print the result as JSON',
          '--verbose  Print every measurement with its full evidence',
          '--fix  Make the changes doctor names that this account may make, and print the sudo command for the rest',
        ],
      ],
    ],
    examples: [
      'hermitbox doctor',
      'hermitbox doctor --verbose',
      'hermitbox doctor --fix',
      'hermitbox doctor --json',
      'hermitbox doctor --metrics http://127.0.0.1:9100/metrics',
    ],
  },
  node: {
    summary:
      'Join this host to a fleet, or manage fleet nodes (operator token).',
    usage: [
      'hermitbox node join [--verify-only | <join-options>]',
      'hermitbox node <verb> [<node-id>] [options]',
    ],
    sections: [
      [
        'Join',
        [
          `join  Join this host to the fleet the token in $${JOIN_TOKEN_ENV} names, as root`,
          '--verify-only  Check the bootstrap and the release it fetches, and install nothing',
          '--allow-image <prefix>  An image prefix this node may start, repeated for each',
          '--address <ip>  The address to serve the fleet on, when the host has several or none',
          '--no-start  Write everything, but leave the service stopped',
        ],
      ],
      [
        'Fleet verbs',
        [
          'ls  List nodes',
          "get <node-id>  Print a node's record",
          "summary  Print the fleet's summary",
          "events  Print the fleet's events",
          'token [<region>] [--node <node-id>]  Print a join token (default region: default); --node enrolls that node again',
          'drain, undrain <node-id>  Stop or resume placing sandboxes on a node',
          'retire, release <node-id>  Retire a node, or release it to its provider',
          'lost <node-id> --fenced-by <proof> --reason <reason> [--force]  Declare a node lost once it is fenced',
          'reinstate, clear-quarantine <node-id>  Return a node to service, or clear its quarantine',
        ],
      ],
      [
        'Provider verbs',
        [
          'shapes <region> --provider <name>  List the shapes a provider offers in a region',
          'acquire <region> --provider <name> --shape <name> [--idempotency-key <key>]  Rent a node',
          "acquisition <acquisition-id>  Print an acquisition's state",
          'cancel-acquisition <acquisition-id>  Cancel an acquisition',
        ],
      ],
      [
        'Environment',
        [
          ...operatorEnvironment[1],
          'HERMITBOX_OPERATOR  The name recorded for the change (default: cli)',
        ],
      ],
    ],
    examples: [
      'hermitbox node ls',
      'hermitbox node token default',
      'hermitbox node drain <node-id>',
    ],
  },
  key: {
    summary: 'Create, list or revoke API keys (operator token).',
    usage: [
      'hermitbox key create --project <project-id> [--name <name>]',
      'hermitbox key ls [--project <project-id>]',
      'hermitbox key revoke <key-id>',
    ],
    sections: [
      [
        'Options',
        [
          '--project <project-id>  create: the project the key is for. ls: list only its keys',
          '--name <name>  create: a name for the key (default: Key)',
        ],
      ],
      operatorEnvironment,
    ],
    examples: [
      'hermitbox key create --project default',
      'hermitbox key ls --project default',
    ],
  },
  project: {
    summary: 'Create and manage projects (operator token).',
    usage: [
      'hermitbox project create [options]',
      'hermitbox project ls',
      'hermitbox project <get|set|freeze|unfreeze|rm|usage> <project-id> [options]',
    ],
    sections: [
      [
        'Verbs',
        [
          'create  Create a project',
          'ls  List projects',
          "get <project-id>  Print a project's record",
          "set <project-id>  Change a project's name or limits",
          'freeze, unfreeze <project-id>  Stop its sandboxes and refuse new work, or permit new work again',
          'rm <project-id>  Delete a project',
          "usage <project-id>  Print a project's usage and limits",
        ],
      ],
      [
        'Options for create and set',
        [
          '--name <name>  The project name (default: Project)',
          '--key  create: also make an API key and print it, once',
          "--expires-in <duration>  Delete the project's data and revoke its keys after this long",
          '--max-units <units>  The most units its running sandboxes hold at once',
          '--max-sandboxes <count>  The most sandboxes it keeps',
          '--max-running <count>  The most sandboxes running at once',
          '--max-units-per-sandbox <units>  The most units one sandbox takes',
          '--max-ttl <duration>  The longest lifetime a sandbox may ask for',
          '--max-idle <duration>  The longest idle time a sandbox may ask for',
          '--max-exec-timeout <duration>  The longest a command may run',
          '--max-snapshots <count>  The most snapshots it keeps',
          '--max-snapshot-bytes <bytes>  The most bytes its snapshots hold',
          '--max-egress-ports <count>  The most host ports its sandboxes publish or reserve',
          '--allowed-images <prefixes>  Comma-separated image prefixes it may start',
          'A limit set to unlimited is removed.',
        ],
      ],
      operatorEnvironment,
    ],
    examples: [
      'hermitbox project create --name staging --key',
      'hermitbox project set <project-id> --max-running 20 --max-idle 30m',
      'hermitbox project usage <project-id>',
    ],
  },
  db: {
    summary: `Postgres for development on this machine, or in your own Cloudflare account (${DB_GUARANTEE}).`,
    usage: [
      'hermitbox db create <name> [--on local|cloudflare]',
      'hermitbox db fork <from> <to> [--on local|cloudflare]',
      'hermitbox db <url|sleep|rm> <name> [--on local|cloudflare]',
      'hermitbox db ls [--on local|cloudflare]',
      'hermitbox db link cloudflare --account <id>',
      'hermitbox db unlink cloudflare [--delete-worker]',
      'hermitbox db bridge <name> [port]',
      'hermitbox db bridge --wire <wss://…/wire> [port]',
    ],
    sections: [
      [
        'Verbs',
        [
          'create <name>  Make an empty database and print its DATABASE_URL',
          "fork <from> <to>  Copy a database, awake or asleep, and print the copy's DATABASE_URL",
          "url <name>  Print a database's URL",
          'ls  List databases, their state and URL',
          'sleep <name>  Close its connections and free its memory; the next connection wakes it',
          'rm <name>  Delete a database and its data',
          'serve  Run the supervisor in the foreground; the other verbs start it when it is not running',
          `link cloudflare  Put the ${WORKER_NAME} Worker in your Cloudflare account; the token (${PERMISSION}, that account only) in CLOUDFLARE_API_TOKEN or on standard input`,
          'unlink cloudflare  Forget the token and key, and say what stays in the account',
          'bridge <name> [port]  Serve a Cloudflare database on 127.0.0.1 and print its DATABASE_URL',
          "bridge --wire <url> [port]  The same for any database at that wire address (the Postgres demo's), its token in HERMITBOX_PG_TOKEN",
        ],
      ],
      [
        'Flags',
        [
          '--on <local|cloudflare>  Where the database is (default: local)',
          '--account <id>  The Cloudflare account to link (or CLOUDFLARE_ACCOUNT_ID)',
          '--delete-worker  With unlink: also delete the Worker and every database in it',
          "--wire <url>  With bridge: the wss:// address of a database's wire, instead of a linked one",
        ],
      ],
      [
        'About them',
        [
          'Each is PGlite (Postgres 17.5 in WebAssembly) on a port on 127.0.0.1, as your own user.',
          `Every connection shares its one backend. With no connection for ${IDLE_MS / MINUTE_MS} minutes it sleeps.`,
          'On Cloudflare each is a Durable Object in your account, with 128 MB; hermitbox holds its key, and a bridge reaches it.',
        ],
      ],
      [
        'Environment',
        [
          `HERMITBOX_DB_IDLE_SECONDS  Seconds without a connection before a database sleeps (default: ${IDLE_MS / SECOND_MS})`,
        ],
      ],
    ],
    examples: [
      'hermitbox db create dev',
      'export DATABASE_URL=$(hermitbox db url dev)',
      'hermitbox db fork dev pr-42',
    ],
  },
  config: {
    summary: 'Print saved client configuration.',
    usage: ['hermitbox config key'],
    sections: [
      ['Verbs', ['key  Print the API key hermitbox up saved for this user']],
    ],
    examples: [
      'hermitbox config key',
      'export HERMITBOX_API_KEY=$(hermitbox config key)',
    ],
  },
}
pages.templates = pages.template as Page
pages.examples = pages.example as Page

const durationPages = ['run', 'sandbox', 'project']
for (const name of durationPages)
  (pages[name] as Page).sections.push(['Durations', [durations]])

/** Help is words for a person: plain unless `style` brings colour. */
const PLAIN: Style = { live: false, color: 'none', width: 80 }

function render(page: Page, name?: string, style = PLAIN) {
  const heading = (text: string) => paint(style, undefined, text, true)
  const lines = [
    heading(page.summary),
    '',
    heading('Usage:'),
    ...page.usage.map((line) => `  ${line}`),
  ]
  for (const [title, rows] of page.sections) {
    const split = rows.map((row) => {
      const at = row.search(/ {2,}/)
      return at < 0
        ? [row, '']
        : [row.slice(0, at), row.slice(at).replace(/^ +/, '')]
    })
    const width = Math.max(
      0,
      ...split.filter(([, right]) => right).map(([left]) => left.length),
    )
    lines.push(
      '',
      heading(`${title}:`),
      ...split.map(([left, right]) =>
        right
          ? `  ${paint(style, 'claw', (left as string).padEnd(width))}  ${right}`
          : `  ${left}`,
      ),
    )
  }
  lines.push(
    '',
    heading('Examples:'),
    ...page.examples.map(
      (line) =>
        `  ${style.color === 'none' ? '' : `${paint(style, 'prompt', '$')} `}${line}`,
    ),
    '',
  )
  lines.push(
    paint(
      style,
      'muted',
      name
        ? `Run 'hermitbox --help' for every command. Docs: ${docs}`
        : `Run 'hermitbox <command> --help' for details. Docs: ${docs}`,
    ),
  )
  return lines.join('\n')
}

const asksHelp = (word: string | undefined) =>
  word === '-h' || word === '--help'

/** The help to print for these arguments, or undefined when they ask for none. A `--` ends the
 * search, so `run -- grep --help` runs grep. `config` alone has nothing to run, so it prints its
 * page. */
export function helpFor(argv: string[], style = PLAIN): string | undefined {
  const [group, ...args] = argv
  if (group === undefined || asksHelp(group))
    return render(root, undefined, style)
  if (group === 'help') {
    const page = args[0] === undefined ? undefined : pages[args[0]]
    return page ? render(page, args[0], style) : render(root, undefined, style)
  }
  if (group === 'config' && args.length === 0)
    return render(pages.config as Page, group, style)
  const end = args.indexOf('--')
  if (!(end < 0 ? args : args.slice(0, end)).some(asksHelp)) return undefined
  const page = pages[group]
  return page ? render(page, group, style) : render(root, undefined, style)
}

/** The page `hermitbox <command> --help` prints, for the test that holds it to the parser. */
export const helpPage = (command: string) =>
  helpFor([command, '--help']) as string
