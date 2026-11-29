// SPDX-License-Identifier: AGPL-3.0-only

import starlight from '@astrojs/starlight'
import { defineConfig } from 'astro/config'
import { address, base, version } from './tools/settings.ts'

export default defineConfig({
  site: address.origin,
  base,
  outDir: `./dist/v${version}`,
  trailingSlash: 'always',
  build: { inlineStylesheets: 'always' },
  integrations: [
    starlight({
      title: 'Hermitbox',
      description: 'Sandboxes on Linux hosts you own.',
      favicon: '/favicon.svg',
      customCss: ['./src/style.css'],
      // The design system, vendored unchanged under public/design-system/ (design-system.lock.json).
      head: [
        {
          tag: 'link',
          attrs: { rel: 'stylesheet', href: `${base}design-system/tokens.css` },
        },
        {
          tag: 'link',
          attrs: {
            rel: 'stylesheet',
            href: `${base}design-system/components/bundle.css`,
          },
        },
      ],
      components: {
        Footer: './src/components/Footer.astro',
        Head: './src/components/Head.astro',
        SiteTitle: './src/components/SiteTitle.astro',
      },
      // Code is deep water in both themes, square, in the design system's mono.
      expressiveCode: {
        themes: ['github-dark-default'],
        styleOverrides: {
          borderRadius: '0',
          borderColor: 'var(--border-strong)',
          codeBackground: 'var(--code-bg)',
          codeFontFamily: 'var(--font-mono)',
          uiFontFamily: 'var(--font-mono)',
          frames: {
            editorTabBarBackground: 'var(--surface-sunk)',
            terminalTitlebarBackground: 'var(--surface-sunk)',
          },
        },
      },
      sidebar: [
        { label: 'Use with your agent', link: '/agents/' },
        {
          label: 'Host Hermitbox',
          items: [
            { label: 'Overview', link: '/hosting/' },
            { autogenerate: { directory: 'host' } },
          ],
        },
        {
          label: 'Connect',
          items: [
            { label: 'Choose a caller', link: '/connect/' },
            { autogenerate: { directory: 'connect' } },
          ],
        },
        {
          label: 'Reference',
          items: [
            { label: 'All documentation', link: '/reference/' },
            { label: 'Tiers', link: '/tiers/' },
            { label: 'API', link: '/api/' },
            { label: 'MCP', link: '/mcp/' },
            { label: 'TypeScript SDK', link: '/sdk/typescript/' },
            { label: 'Python SDK', link: '/sdk/python/' },
          ],
        },
      ],
    }),
  ],
})
