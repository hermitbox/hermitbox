---
title: Git
description: Clone a repository into a sandbox, read its status, diff and log, switch and make branches, and commit, push and pull, with a token that never touches the sandbox's disk.
---

# Git

Clone a repository into a sandbox, then read its status, diff and log, switch branches, commit,
push and pull. A token for a private repository is used for that one call and never written to the
sandbox's disk or its Git config.

```ts
import { Hermitbox } from 'hermitbox'

const hb = new Hermitbox()
const box = await hb.sandbox()

await box.git.clone('https://github.com/acme/web.git', { depth: 1 })
await box.files.write('repo/README.md', '# Web\n')
await box.git.add('README.md')
const { value } = await box.git.commit('Update the README', {
  author: { name: 'Build bot', email: 'bot@example.com' },
})
console.log(value.hash)
```

```python
from hermitbox import Hermitbox

hb = Hermitbox()
box = hb.sandbox()

box.git.clone('https://github.com/acme/web.git', depth=1)
box.files.write('repo/README.md', '# Web\n')
box.git.add('README.md')
result = box.git.commit(
    'Update the README',
    author={'name': 'Build bot', 'email': 'bot@example.com'},
)
print(result['value']['hash'])
```

```rust
use hermitbox::{GitAuthor, GitCloneOptions, GitCommitOptions, Hermitbox};

let hb = Hermitbox::new()?;
let sandbox = hb.sandbox().await?;

let git = sandbox.git();
git.clone_repo(
    "https://github.com/acme/web.git",
    GitCloneOptions::new().depth(1),
)
.await?;
sandbox.files().write("repo/README.md", "# Web\n").await?;
git.add(&["README.md"], None).await?;
let commit = git
    .commit(
        "Update the README",
        GitCommitOptions {
            author: Some(GitAuthor {
                name: "Build bot".into(),
                email: "bot@example.com".into(),
            }),
            timeout: None,
        },
    )
    .await?;
println!("{}", commit.value);
```

| Method | What it does |
| --- | --- |
| [`git.clone(url, options)`](#clone-a-repository) | Clones a repository into the sandbox |
| [`git.status()`](#read-its-status) | Lists changed and untracked files |
| [`git.diff(options)`](#read-the-diff) | Returns the diff of the working tree or the staged changes |
| [`git.log(options)`](#read-the-log) | Returns the latest commits |
| [`git.branch(name?)`](#list-and-make-branches) | Lists branches, or makes one |
| [`git.checkout(ref, options)`](#switch-branches) | Switches to a branch or commit, or makes a branch and switches |
| [`git.add(paths)`](#stage-and-commit) | Stages files |
| [`git.commit(message, options)`](#stage-and-commit) | Commits what is staged |
| [`git.push(options)`](#push-and-pull) | Pushes the current branch |
| [`git.pull()`](#push-and-pull) | Pulls, fast-forward only |

Every method returns `{ value, raw }`: `value` is the parsed answer and `raw` is the
[command result](commands.md#run-a-command) Git gave. Python returns the same as a dict, and Rust
as a `GitResult` with `value` and `raw` fields.

## Get a repository

### Clone a repository

`git.clone(url, options)` clones a repository into `repo/` in the data directory, or the `path`
you give. Later calls on the same `box.git` work in that folder.

```ts
import { Hermitbox } from 'hermitbox'

const hb = new Hermitbox()
const box = await hb.sandbox()

await box.git.clone('https://github.com/acme/private.git', {
  path: 'app',
  branch: 'main',
  depth: 1,
  token: process.env.GITHUB_TOKEN,
})
```

```python
import os

from hermitbox import Hermitbox

hb = Hermitbox()
box = hb.sandbox()

box.git.clone(
    'https://github.com/acme/private.git',
    path='app',
    branch='main',
    depth=1,
    token=os.environ['GITHUB_TOKEN'],
)
```

```rust
use hermitbox::{GitCloneOptions, Hermitbox};

let hb = Hermitbox::new()?;
let sandbox = hb.sandbox().await?;

sandbox
    .git()
    .clone_repo(
        "https://github.com/acme/private.git",
        GitCloneOptions::new()
            .path("app")
            .branch("main")
            .depth(1)
            .token(std::env::var("GITHUB_TOKEN")?),
    )
    .await?;
```

| Option | Type | Default | What it does |
| --- | --- | --- | --- |
| `path` | string | `repo` | The folder to clone into, relative to the data directory |
| `branch` | string | the remote's default | The branch or tag to check out |
| `depth` | number | full history | How many commits of history to fetch |
| `token` | string | none | An HTTPS token for a private repository, used for this call only |
| `timeout` | duration | 5 minutes | Stops the clone after this long |

`value` is `{ path }`, the folder it cloned into; Rust returns the path as a string. A token needs
an `https://` URL, and a URL can't carry a user, password, query or fragment.

To clone while you create the sandbox, pass `repo`, `branch` and `token` to
[`hb.sandbox`](sandboxes.md#create-a-sandbox); the repository is in `repo/` when the call returns.

## Read the repository

### Read its status

`git.status()` lists every changed, staged and untracked file. `value.clean` is `true` when there
is nothing to commit.

```ts
import { Hermitbox } from 'hermitbox'

const hb = new Hermitbox()
const box = await hb.sandbox({ repo: 'https://github.com/acme/web.git' })

const { value } = await box.git.status()
for (const entry of value.entries) console.log(entry.status, entry.path)
```

```python
from hermitbox import Hermitbox

hb = Hermitbox()
box = hb.sandbox(repo='https://github.com/acme/web.git')

status = box.git.status()['value']
for entry in status['entries']:
    print(entry['status'], entry['path'])
```

```rust
use hermitbox::{Hermitbox, SandboxOptions};

let hb = Hermitbox::new()?;
let sandbox = hb
    .create_sandbox(SandboxOptions::new().repo("https://github.com/acme/web.git"))
    .await?;

let status = sandbox.git().status(None).await?.value;
for entry in status.entries {
    println!("{} {}", entry.status, entry.path);
}
```

Each entry's `status` is Git's two-letter short status, such as ` M` (changed), `A ` (staged) or
`??` (untracked).

### Read the diff

`git.diff()` returns the diff of what you changed and haven't staged, as `value.patch`. With
`staged: true` it returns what you staged instead.

```ts
import { Hermitbox } from 'hermitbox'

const hb = new Hermitbox()
const box = await hb.sandbox({ repo: 'https://github.com/acme/web.git' })

const { value } = await box.git.diff({ staged: true })
console.log(value.patch)
```

```python
from hermitbox import Hermitbox

hb = Hermitbox()
box = hb.sandbox(repo='https://github.com/acme/web.git')

patch = box.git.diff(staged=True)['value']['patch']
```

```rust
use hermitbox::{GitDiffOptions, Hermitbox, SandboxOptions};

let hb = Hermitbox::new()?;
let sandbox = hb
    .create_sandbox(SandboxOptions::new().repo("https://github.com/acme/web.git"))
    .await?;

let patch = sandbox
    .git()
    .diff(GitDiffOptions {
        staged: true,
        timeout: None,
    })
    .await?
    .value;
```

Rust returns the patch itself as `value`.

### Read the log

`git.log({ limit })` returns the latest commits on the current branch, newest first, 10 unless you
pass a `limit`.

```ts
import { Hermitbox } from 'hermitbox'

const hb = new Hermitbox()
const box = await hb.sandbox({ repo: 'https://github.com/acme/web.git' })

const { value } = await box.git.log({ limit: 5 })
for (const commit of value) console.log(commit.hash, commit.subject)
```

```python
from hermitbox import Hermitbox

hb = Hermitbox()
box = hb.sandbox(repo='https://github.com/acme/web.git')

for commit in box.git.log(limit=5)['value']:
    print(commit['hash'], commit['subject'])
```

```rust
use hermitbox::{GitLogOptions, Hermitbox, SandboxOptions};

let hb = Hermitbox::new()?;
let sandbox = hb
    .create_sandbox(SandboxOptions::new().repo("https://github.com/acme/web.git"))
    .await?;

let log = sandbox
    .git()
    .log(GitLogOptions {
        limit: Some(5),
        timeout: None,
    })
    .await?;
for commit in log.value {
    println!("{} {}", commit.hash, commit.subject);
}
```

Each commit has `hash`, `author` (`name` and `email`), `at` (an ISO 8601 time) and `subject`.

## Branches

### List and make branches

`git.branch()` returns the names of the local branches. `git.branch(name)` makes a branch at the
current commit without switching to it.

```ts
import { Hermitbox } from 'hermitbox'

const hb = new Hermitbox()
const box = await hb.sandbox({ repo: 'https://github.com/acme/web.git' })

const { value: branches } = await box.git.branch()
await box.git.branch('feature/login')
```

```python
from hermitbox import Hermitbox

hb = Hermitbox()
box = hb.sandbox(repo='https://github.com/acme/web.git')

branches = box.git.branch()['value']
box.git.branch('feature/login')
```

```rust
use hermitbox::{Hermitbox, SandboxOptions};

let hb = Hermitbox::new()?;
let sandbox = hb
    .create_sandbox(SandboxOptions::new().repo("https://github.com/acme/web.git"))
    .await?;

let branches = sandbox.git().branch(None, None).await?.value;
sandbox.git().branch(Some("feature/login"), None).await?;
```

### Switch branches

`git.checkout(ref)` switches to a branch, tag or commit. With `create: true` it makes the branch
first, like `git checkout -b`.

```ts
import { Hermitbox } from 'hermitbox'

const hb = new Hermitbox()
const box = await hb.sandbox({ repo: 'https://github.com/acme/web.git' })

await box.git.checkout('feature/login', { create: true })
```

```python
from hermitbox import Hermitbox

hb = Hermitbox()
box = hb.sandbox(repo='https://github.com/acme/web.git')

box.git.checkout('feature/login', create=True)
```

```rust
use hermitbox::{GitCheckoutOptions, Hermitbox, SandboxOptions};

let hb = Hermitbox::new()?;
let sandbox = hb
    .create_sandbox(SandboxOptions::new().repo("https://github.com/acme/web.git"))
    .await?;

sandbox
    .git()
    .checkout(
        "feature/login",
        GitCheckoutOptions {
            create: true,
            timeout: None,
        },
    )
    .await?;
```

A name or ref that starts with `-` is refused, so it can't be read as a Git option.

## Commit and share

### Stage and commit

`git.add(paths)` stages one path or a list of them, relative to the repository. `git.commit(message,
options)` commits what is staged and returns the new commit's hash.

```ts
import { Hermitbox } from 'hermitbox'

const hb = new Hermitbox()
const box = await hb.sandbox({ repo: 'https://github.com/acme/web.git' })

await box.git.add(['src', 'package.json'])
const { value } = await box.git.commit('Add the login page', {
  author: { name: 'Build bot', email: 'bot@example.com' },
})
```

```python
from hermitbox import Hermitbox

hb = Hermitbox()
box = hb.sandbox(repo='https://github.com/acme/web.git')

box.git.add(['src', 'package.json'])
result = box.git.commit(
    'Add the login page',
    author={'name': 'Build bot', 'email': 'bot@example.com'},
)
```

```rust
use hermitbox::{GitAuthor, GitCommitOptions, Hermitbox, SandboxOptions};

let hb = Hermitbox::new()?;
let sandbox = hb
    .create_sandbox(SandboxOptions::new().repo("https://github.com/acme/web.git"))
    .await?;

sandbox.git().add(&["src", "package.json"], None).await?;
let hash = sandbox
    .git()
    .commit(
        "Add the login page",
        GitCommitOptions {
            author: Some(GitAuthor {
                name: "Build bot".into(),
                email: "bot@example.com".into(),
            }),
            timeout: None,
        },
    )
    .await?
    .value;
```

`author` sets both the author and the committer. Without it, Git uses the sandbox's own Git
config, and fails with `git_failed` if that has no name and email. Commits are never signed.

### Push and pull

`git.push({ token })` pushes the current branch to the repository this sandbox handle cloned.
Pass `remoteUrl` to push somewhere else, or from a handle that didn't clone, such as a sandbox
looked up by ID. `git.pull()` pulls and fast-forwards, and fails rather than make a merge commit.

```ts
import { Hermitbox } from 'hermitbox'

const hb = new Hermitbox()
const box = await hb.sandbox({ repo: 'https://github.com/acme/web.git' })

await box.git.push({ token: process.env.GITHUB_TOKEN })
await box.git.push({
  token: process.env.GITHUB_TOKEN,
  remoteUrl: 'https://github.com/acme/web-preview.git',
})
await box.git.pull()
```

```python
import os

from hermitbox import Hermitbox

hb = Hermitbox()
box = hb.sandbox(repo='https://github.com/acme/web.git')

box.git.push(token=os.environ['GITHUB_TOKEN'])
box.git.push(
    token=os.environ['GITHUB_TOKEN'],
    remote_url='https://github.com/acme/web-preview.git',
)
box.git.pull()
```

```rust
use hermitbox::{GitPushOptions, Hermitbox, SandboxOptions};

let hb = Hermitbox::new()?;
let sandbox = hb
    .create_sandbox(SandboxOptions::new().repo("https://github.com/acme/web.git"))
    .await?;

let git = sandbox.git();
let token = std::env::var("GITHUB_TOKEN")?;
git.push(GitPushOptions::new().token(token.clone())).await?;
git.push(
    GitPushOptions::new()
        .token(token)
        .remote_url("https://github.com/acme/web-preview.git"),
)
.await?;
git.pull(None).await?;
```

| Option | Type | Default | What it does |
| --- | --- | --- | --- |
| `token` | string | none | A token for the push, sent over HTTPS to the push URL's host only |
| `remoteUrl` | string | the URL this handle cloned | The HTTPS URL to push to (`remote_url` in Python and Rust) |
| `timeout` | duration | 5 minutes | Stops the push after this long |

A push with a token never goes to the sandbox's own `origin`, which code in the sandbox can
change. Without `remoteUrl` and without a clone by this handle, it fails with
`untrusted_git_remote`. A repository setting that could send the request elsewhere, such as
`url.*`, `http.*`, `credential.*` or `include.*`, fails it with `unsafe_git_config`.

## Errors

| Code | When |
| --- | --- |
| `git_failed` | Git exited with an error. The message has Git's own words, and `details.raw` the whole result |
| `git_output_truncated` | Git printed more than 1 MiB, so the parsed answer would be incomplete |
| `untrusted_git_remote` | A push with a token has no `remoteUrl` and this handle cloned nothing |
| `unsafe_git_config` | A push with a token found a repository setting that could redirect it |

Each call except clone, push and pull stops after 30 seconds unless you pass `timeout`. A token
that appears in Git's output is replaced with `[redacted]` before you see it.

## How it works

Each method runs one `git` command in the sandbox with fixed arguments, so nothing you pass is read
by a shell. A token goes to Git through a credential helper limited to one host, for that one
command; it never appears in a URL, an argument, a file or the repository's config. It is in the
`git` process's environment while that command runs, where other code in the sandbox can read it,
so give an untrusted sandbox a short-lived token scoped to one repository. Clone, push
and pull need a sandbox whose network reaches the remote.

## Next steps

- [Files](files.md): edit what you cloned.
- [Commands](commands.md): build and test it.
- [Sandboxes](sandboxes.md): create a sandbox with a repository already cloned.
