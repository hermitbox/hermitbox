<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="../.github/assets/header-dark.png">
    <img alt="Hermitbox: sandboxes on Linux hosts you own" src="../.github/assets/header-light.png" width="100%">
  </picture>
</p>

# Hermitbox documentation site

<p>
  <a href="../README.md">Hermitbox</a> ·
  <a href="https://docs.hermitbox.dev/">Docs</a>
</p>

This directory builds the documentation at docs.hermitbox.dev. Astro Starlight reads the canonical `docs/` Markdown and
both SDK READMEs directly; no second Markdown tree is generated. Astro, Starlight, Pagefind and the
parsers are pinned in this directory's own lockfile, so they stay out of the release image
workspace. The `hermitbox-docs` Worker in `infra/docs/` serves the build.

## Check and preview

Build the site and check it: canonical bodies and coverage, local links and anchors, and
TypeScript. Dependencies install with scripts disabled, and builds send no telemetry.

```sh
bun site/check.ts
```

`bun run check` runs the same checks and their negative tests. To preview the built site, run:

```sh
bun run --cwd site preview --port 4329
```

Use the address Astro prints, and stop it with `./node_modules/.bin/astro preview stop` from
`site/`.

To review the files without a server, open `site/review/index.html`. It keeps the rendered content,
styles and relative links; its notice says that search and navigation need the full HTTP site.
`site/dist/v<version>/` holds that full site and its Pagefind index. CI's `hermitbox-site-review`
artifact contains both `dist/` and `review/`.

## How this is tested

The end-to-end job builds this site and runs every connect block against a real `hermitboxd`, on
the container and process defaults. Node imports the release SDK build. Python, the real CLI, the
Action's composite shell and the reference MCP client run the extracted blocks.

Webhook registration saves a private secret file. CI checks real signed lifecycle deliveries, then
removes its registration.

## Publish

Publication is off by default. A maintainer can run `bun site/publish.ts` with
`HERMITBOX_SITE_PUBLISH=1`, `HERMITBOX_SITE_URL` and `HERMITBOX_SITE_PUBLISH_DIR` set. The
directory must exist and be served at that URL's base path.

The command needs a clean checkout at the exact local release tag. It builds and checks that
source, verifies its file inventory and checksums, and stages an immutable `v<version>/` directory.

It keeps previous versions and atomically updates its own root index. It refuses an index it doesn't
own, symlinks, changed versions, untracked public assets and mismatched build addresses.

Set the same optional `HERMITBOX_SITE_URL` on a control service to link its welcome page to the
guide for its running version. Image startup passes it on privately; unset, no documentation
address is invented. Because old versions are kept, older installs keep their guide addresses.

`bun control/tools/release.ts generate` updates the Action guide from the version Cargo owns, and
the release check rejects drift. Generated artifacts keep upstream third-party licences and notices
without copying those packages' code into the repository.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="../.github/assets/divider-dark.png">
    <img alt="" src="../.github/assets/divider-light.png" width="100%">
  </picture>
</p>

Part of [Hermitbox](../README.md), sandboxes on Linux hosts you own. [AGPL-3.0-only](../LICENSE.md).
