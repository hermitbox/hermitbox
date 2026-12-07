# AI SDK with a sandbox

The AI SDK's generateText with Hermitbox's tools, in TypeScript.

`read-project.ts` exports `readProject(model, box)`. It gives the model read-only tools and asks it
to summarize the project from its README.md.

## Run it

You need Hermitbox on this machine (`curl -fsSL https://hbx.sh | sh`), which the SDK finds by
itself, and a key for your model's provider.

```sh
bun install
```

Then call it from your own code with your model and a sandbox:

- in TypeScript, `await new Hermitbox().sandbox()`, with `Hermitbox` from `hermitbox`.
