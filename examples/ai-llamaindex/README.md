# LlamaIndex with a sandbox

A LlamaIndex function agent with Hermitbox's tools, in TypeScript and Python.

`read-project.ts` exports `readProject(llm, box)`, and `read_project.py` defines
`read_project(model, box)` for an asynchronous sandbox. Each gives the model read-only tools scoped
to `project/` and asks it to read `notes.txt` there.

## Run it

You need Hermitbox on this machine (`curl -fsSL https://hbx.sh | sh`), which the SDK finds by
itself, and a key for your model's provider.

```sh
bun install                             # for read-project.ts
pip install 'hermitbox[ai-llamaindex]'  # for read_project.py
```

Then call it from your own code with your model and a sandbox:

- in TypeScript, `await new Hermitbox().sandbox()`, with `Hermitbox` from `hermitbox`;
- in Python, `await hb.sandbox()` inside `async with Hermitbox() as hb:`.
