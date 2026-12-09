// SPDX-License-Identifier: AGPL-3.0-only

import { fileURLToPath } from 'node:url'
import starlight from '@astrojs/starlight'
import { defineConfig } from 'astro/config'
import {
  codeFrame,
  deepWater,
  hastPlugins,
  mdastPlugins,
} from './src/markdown.ts'
import { checkSidebarIcons } from './src/tree-icons.ts'
import { designAsset } from './tools/design.ts'
import { address, base, dirName } from './tools/settings.ts'

// A newcomer's path first (introduction, getting started, concepts), then tasks, the
// agents and frameworks Hermitbox plugs into, where to host it, and the reference.
// Each entry's icon is in src/tree-icons.ts, and the build stops on an entry without one.
const sidebar = [
  { label: 'Introduction', link: '/' },
  {
    label: 'Get started',
    items: [
      { label: 'Quickstart', link: '/get-started/quickstart/' },
      { label: 'Install', link: '/get-started/install/' },
      { label: 'Nightly channel', link: '/get-started/nightly/' },
      { label: 'Connect your agent', link: '/get-started/agents/' },
      {
        label: 'Connect from code',
        items: [
          { label: 'Choose a caller', link: '/get-started/connect/' },
          { label: 'TypeScript', link: '/get-started/typescript/' },
          { label: 'Python', link: '/get-started/python/' },
          { label: 'Rust', link: '/get-started/rust/' },
          { label: 'CLI', link: '/get-started/cli/' },
          { label: 'HTTP', link: '/get-started/http/' },
        ],
      },
    ],
  },
  {
    label: 'SDK',
    items: [
      { label: 'Overview', link: '/sdk/' },
      { label: 'Client and config', link: '/sdk/client/' },
      { label: 'Sandboxes', link: '/sdk/sandboxes/' },
      { label: 'Commands', link: '/sdk/commands/' },
      { label: 'Files', link: '/sdk/files/' },
      { label: 'Git', link: '/sdk/git/' },
      { label: 'Ports and previews', link: '/sdk/ports/' },
      { label: 'Snapshots and forks', link: '/sdk/snapshots/' },
      { label: 'Sleep and wake', link: '/sdk/lifecycle/' },
      { label: 'Logs and metrics', link: '/sdk/observe/' },
    ],
  },
  {
    label: 'Concepts',
    items: [
      { label: 'Sandboxes', link: '/concepts/sandboxes/' },
      { label: 'Lifecycle', link: '/concepts/lifecycle/' },
      { label: 'Isolation tiers', link: '/concepts/isolation/' },
      { label: 'Templates', link: '/concepts/templates/' },
      { label: 'Nodes and fleet', link: '/concepts/fleet/' },
      { label: 'Security model', link: '/concepts/security/' },
    ],
  },
  {
    label: 'Guides',
    items: [
      { label: 'Run code', link: '/guides/code-interpreter/' },
      {
        label: 'Browser and desktop',
        link: '/guides/browser-and-desktop/',
      },
      { label: 'Virtual machines', link: '/guides/virtual-machines/' },
      {
        label: 'Templates from code',
        link: '/guides/templates-from-code/',
      },
      { label: 'Webhooks', link: '/guides/webhooks/' },
      { label: 'Development databases', link: '/guides/databases/' },
      {
        label: 'Container engines (experiment)',
        link: '/guides/docker-clients/',
      },
      { label: 'Add machines', link: '/guides/add-machines/' },
      { label: 'Operate a fleet', link: '/guides/operate/' },
    ],
  },
  {
    label: 'Showcases',
    items: [
      { label: 'All showcases', link: '/showcases/' },
      {
        label: 'Get a preview from git push',
        link: '/showcases/get-a-preview-from-git-push/',
      },
      {
        label: 'Get your own agent',
        link: '/showcases/get-your-own-agent/',
      },
      {
        label: 'Get your own app builder',
        link: '/showcases/get-your-own-app-builder/',
      },
      {
        label: 'Get your own Postgres',
        link: '/showcases/get-your-own-postgres/',
      },
      {
        label: 'Get your own Linux computer',
        link: '/showcases/get-your-own-linux/',
      },
      {
        label: 'Get your own MCP URL',
        link: '/showcases/get-your-own-mcp-url/',
      },
      {
        label: 'Get your own sandbox',
        link: '/showcases/get-your-own-sandbox/',
      },
      {
        label: 'Get your own browser',
        link: '/showcases/get-your-own-browser/',
      },
      {
        label: 'Rewind and fork a Linux machine',
        link: '/showcases/rewind-and-fork-a-linux-machine/',
      },
    ],
  },
  {
    label: 'Integrations',
    items: [
      {
        label: 'Agents',
        items: [
          { label: 'Claude', link: '/integrations/claude/' },
          { label: 'Cursor', link: '/integrations/cursor/' },
          { label: 'VS Code', link: '/integrations/vscode/' },
          { label: 'Codex', link: '/integrations/codex/' },
          { label: 'ChatGPT', link: '/integrations/chatgpt/' },
          { label: 'Any MCP client', link: '/integrations/mcp/' },
        ],
      },
      {
        label: 'Frameworks',
        items: [
          {
            label: 'GitHub Actions',
            link: '/integrations/github-actions/',
          },
          { label: 'Rivet', link: '/integrations/rivet/' },
          {
            label: 'Rivet agent harness',
            link: '/integrations/rivet-harness/',
          },
          { label: 'agentOS', link: '/integrations/agentos/' },
        ],
      },
    ],
  },
  {
    label: 'Hosting',
    items: [
      { label: 'Choose where', link: '/hosting/' },
      { label: 'Cloudflare', link: '/hosting/cloudflare/' },
      { label: 'Railway', link: '/hosting/railway/' },
      { label: 'Render', link: '/hosting/render/' },
      { label: 'Fly.io', link: '/hosting/fly/' },
      { label: 'Koyeb', link: '/hosting/koyeb/' },
      { label: 'Coolify', link: '/hosting/coolify/' },
      { label: 'DigitalOcean', link: '/hosting/digitalocean/' },
      { label: 'Your own machine', link: '/hosting/own-machine/' },
      { label: 'Server with root', link: '/hosting/server/' },
      { label: 'Release image', link: '/hosting/container/' },
    ],
  },
  {
    label: 'Reference',
    items: [
      { label: 'TypeScript SDK', link: '/sdk/typescript/' },
      { label: 'Python SDK', link: '/sdk/python/' },
      { label: 'Rust SDK', link: '/sdk/rust/' },
      { label: 'CLI', link: '/reference/cli/' },
      { label: 'HTTP API', link: '/reference/api/' },
      { label: 'MCP tools', link: '/reference/mcp/' },
      { label: 'Built-in templates', link: '/reference/templates/' },
      { label: 'Tiers in depth', link: '/reference/tiers/' },
      { label: 'Capabilities', link: '/reference/capabilities/' },
      {
        label: 'Host capabilities',
        link: '/reference/host-capabilities/',
      },
      {
        label: 'Internals',
        collapsed: true,
        items: [
          { label: 'Architecture', link: '/reference/architecture/' },
          { label: 'Threat model', link: '/reference/threat-model/' },
          { label: 'Node protocol', link: '/reference/protocol/' },
          { label: 'Sandbox agent', link: '/reference/sandbox-agent/' },
          { label: 'Process tier', link: '/reference/process-tier/' },
          { label: 'Network policy', link: '/reference/bpf/' },
          { label: 'Store leases', link: '/reference/store-lease/' },
          { label: 'Speed', link: '/reference/speed/' },
          { label: 'Edge', link: '/reference/edge/' },
          { label: 'Decisions', link: '/decisions/' },
          { label: 'Upstream patches', link: '/upstream/open-orange/' },
        ],
      },
      { label: 'All documentation', link: '/reference/' },
    ],
  },
]
checkSidebarIcons(sidebar)

export default defineConfig({
  site: address.origin,
  base,
  outDir: `./dist/${dirName}`,
  trailingSlash: 'always',
  build: { inlineStylesheets: 'always' },
  // Links load on hover, and the client router swaps only what changes between pages.
  prefetch: { prefetchAll: true, defaultStrategy: 'hover' },
  // Code is deep water in both themes, in the design system's code tokens and code frame.
  markdown: {
    shikiConfig: { theme: deepWater, transformers: [codeFrame] },
  },
  // Mermaid draws the docs' diagrams in the page (src/diagrams.ts); its optional ELK layout is
  // elkjs, EPL-2.0 or GPL-3.0, which the bundle leaves out (src/no-elk.ts).
  vite: {
    resolve: {
      alias: {
        'elkjs/lib/elk.bundled.js': fileURLToPath(
          new URL('./src/no-elk.ts', import.meta.url),
        ),
      },
    },
  },
  integrations: [
    {
      // Before Starlight, so the asides claim their directives before Starlight restores the rest.
      name: 'hermitbox-docs-markdown',
      hooks: {
        'astro:config:setup': ({ config }) => {
          const processor = config.markdown.processor as
            | {
                name: string
                options: { mdastPlugins: unknown[]; hastPlugins: unknown[] }
              }
            | undefined
          if (processor?.name !== 'satteri')
            throw new Error('The docs expect the satteri Markdown processor')
          processor.options.mdastPlugins.push(...mdastPlugins)
          processor.options.hastPlugins.push(...hastPlugins)
        },
      },
    },
    starlight({
      title: 'Hermitbox',
      description:
        'Sandboxes for your agents and your code, on Linux machines you own.',
      favicon: '/favicon.svg',
      customCss: ['./src/style.css'],
      // The design system, vendored unchanged under public/design-system/ (design-system.lock.json),
      // each address versioned by its digest.
      head: [
        {
          tag: 'link',
          attrs: { rel: 'stylesheet', href: designAsset('tokens.css') },
        },
        {
          tag: 'link',
          attrs: {
            rel: 'stylesheet',
            href: designAsset('components/bundle.css'),
          },
        },
        {
          tag: 'script',
          attrs: {
            src: designAsset('components/bundle.js'),
            defer: true,
          },
        },
      ],
      // The design system's docs parts (Docs › Foundations and Content) in place of Starlight's.
      components: {
        ContentPanel: './src/components/ContentPanel.astro',
        Footer: './src/components/Footer.astro',
        Head: './src/components/Head.astro',
        Header: './src/components/Header.astro',
        Hero: './src/components/Hero.astro',
        MarkdownContent: './src/components/MarkdownContent.astro',
        PageFrame: './src/components/PageFrame.astro',
        PageSidebar: './src/components/PageSidebar.astro',
        PageTitle: './src/components/PageTitle.astro',
        Pagination: './src/components/Pagination.astro',
        Search: './src/components/Search.astro',
        Sidebar: './src/components/Sidebar.astro',
        SiteTitle: './src/components/SiteTitle.astro',
        TableOfContents: './src/components/TableOfContents.astro',
        ThemeSelect: './src/components/ThemeSelect.astro',
        TwoColumnContent: './src/components/TwoColumnContent.astro',
      },
      expressiveCode: false,
      sidebar,
    }),
  ],
})
