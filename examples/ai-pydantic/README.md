# Pydantic AI with a sandbox

A Pydantic AI agent with Hermitbox's tools, in Python.

`read_project.py` defines `read_project(model, box)` for an asynchronous sandbox. It gives the model
read-only tools scoped to `project/` and asks it to read `notes.txt` there.

## Run it

You need Hermitbox on this machine (`curl -fsSL https://hbx.sh | sh`), which the SDK finds by
itself, and a key for your model's provider.

```sh
pip install 'hermitbox[ai-pydantic]'
```

Then call it from your own code with your model and a sandbox:

- in Python, `await hb.sandbox()` inside `async with Hermitbox() as hb:`.
