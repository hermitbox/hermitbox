# Claude Agent SDK with a sandbox

A Claude Agent SDK query with Hermitbox's tools, in TypeScript.

`read-project.ts` exports `readProject(box)`. It serves Hermitbox's read-only tools, scoped to
`project/`, as an in-process MCP server and asks the model to read `notes.txt` there.

## Run it

You need Hermitbox on this machine (`curl -fsSL https://hbx.sh | sh`), which the SDK finds by
itself, and a key for your model's provider.

```sh
bun install
```

Then call it from your own code with your model and a sandbox:

- in TypeScript, `await new Hermitbox().sandbox()`, with `Hermitbox` from `hermitbox`.
