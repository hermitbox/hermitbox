// SPDX-License-Identifier: AGPL-3.0-only
/** Bun embeds release trust anchors and starter project source as text in the executable. */
declare module '*.pem' {
  const text: string
  export default text
}
declare module '*.jsx' {
  const text: string
  export default text
}
declare module '*.md' {
  const text: string
  export default text
}
declare module '*.cjs' {
  const text: string
  export default text
}
declare module '*next.config.js' {
  const text: string
  export default text
}
declare module '*vite/dev.mjs' {
  const text: string
  export default text
}
declare module '*vite/project.test.mjs' {
  const text: string
  export default text
}
declare module '*src/main.js' {
  const text: string
  export default text
}
declare module '*vite.config.mjs' {
  const text: string
  export default text
}
declare module '*.vue' {
  const text: string
  export default text
}
// The Postgres bridge bundled into one file (integrations/postgres/scripts/bridge-bundle.ts).
declare module '*bridge.bundle.txt' {
  const text: string
  export default text
}
declare module '*.html.txt' {
  const text: string
  export default text
}
declare module '*.starter.mjs' {
  const text: string
  export default text
}
declare module '*.svelte' {
  const text: string
  export default text
}
declare module '*.astro' {
  const text: string
  export default text
}

declare module '*.py' {
  const text: string
  export default text
}
declare module '*-requirements.txt' {
  const text: string
  export default text
}
declare module '*.ts.txt' {
  const text: string
  export default text
}

declare module '*.go' {
  const text: string
  export default text
}

declare module '*.sh' {
  const text: string
  export default text
}

declare module '*.rb' {
  const text: string
  export default text
}

declare module '*.php' {
  const text: string
  export default text
}

declare module '*.rs' {
  const text: string
  export default text
}

declare module '*.toml' {
  const text: string
  export default text
}

declare module '*.lock' {
  const text: string
  export default text
}

declare module '*.java' {
  const text: string
  export default text
}

declare module '*.cs' {
  const text: string
  export default text
}

declare module '*.ipynb' {
  const text: string
  export default text
}

declare module '*.xml' {
  const text: string
  export default text
}

declare module '*.properties' {
  const text: string
  export default text
}

declare module '*Gemfile' {
  const text: string
  export default text
}

declare module '*Rakefile' {
  const text: string
  export default text
}

declare module '*.ru' {
  const text: string
  export default text
}

declare module '*.ex' {
  const text: string
  export default text
}

declare module '*.exs' {
  const text: string
  export default text
}

declare module '*.sql' {
  const text: string
  export default text
}
/** The Dockerfile, for the base image pins it owns. */
declare module '*/Dockerfile' {
  const text: string
  export default text
}
// The starters import these as text. bun-types declares every `*.xml` import as a parsed XML
// document, and a relative prefix outranks that wildcard.
declare module '../../desktop/*jwm.xml' {
  const text: string
  export default text
}
declare module './*pom.xml' {
  const text: string
  export default text
}
declare module './*maven-settings.xml' {
  const text: string
  export default text
}
declare module '*.css' {
  const text: string
  export default text
}
// PGlite's module and file bundle, imported with `type: 'file'`: a path Bun can read, inside the
// executable once compiled.
declare module '*/pglite.wasm' {
  const path: string
  export default path
}
declare module '*/pglite.data' {
  const path: string
  export default path
}
