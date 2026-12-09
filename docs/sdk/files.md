---
title: Files
description: Read and write files in a sandbox, list and search folders, upload and download from your machine, sync a folder, share a file by URL and watch for changes.
---

# Files

Read and write the files in a sandbox's data directory, the folder it keeps through sleep,
snapshots and forks. You can also search it, copy files and folders between your machine and the
sandbox, and watch it for changes. Paths are relative to that folder.

```ts
import { Hermitbox } from 'hermitbox'

const hb = new Hermitbox()
const box = await hb.sandbox()

await box.files.write('app/hello.txt', 'hello\n')
const text = await box.files.read('app/hello.txt')
console.log(text) // hello
```

```python
from hermitbox import Hermitbox

hb = Hermitbox()
box = hb.sandbox()

box.files.write('app/hello.txt', 'hello\n')
text = box.files.read('app/hello.txt')
print(text)  # hello
```

```rust
use hermitbox::Hermitbox;

let hb = Hermitbox::new()?;
let sandbox = hb.sandbox().await?;

sandbox.files().write("app/hello.txt", "hello\n").await?;
let text = sandbox.files().read("app/hello.txt").await?;
println!("{text}"); // hello
```

| Method | What it does |
| --- | --- |
| [`files.write(path, data)`](#write-a-file) | Writes text, bytes or a stream to a file |
| [`files.read(path)`](#read-a-file) | Reads a file as text, or as bytes with `readBytes` |
| [`files.readStream(path)`](#read-a-file) | Reads a file as a stream |
| [`files.list(path)`](#list-a-folder) | Lists a folder |
| [`files.stat(path)`](#read-what-a-file-is) | Reads a file's kind, size and time |
| [`files.exists(path)`](#read-what-a-file-is) | Says whether a path exists |
| [`files.mkdir(path)`](#make-move-and-delete) | Makes a folder and its parents |
| [`files.move(from, to)`](#make-move-and-delete) | Moves or renames a file or folder |
| [`files.delete(path)`](#make-move-and-delete) | Deletes a file or an empty folder |
| [`files.chmod(path, mode)`](#make-move-and-delete) | Sets a file's permissions |
| [`files.find(pattern)`](#find-files-by-name) | Finds paths that match a glob |
| [`files.grep(pattern, { paths })`](#search-inside-files) | Finds lines that match a regular expression |
| [`files.replace(pattern, text, { paths })`](#replace-text-in-files) | Replaces every match with text |
| [`files.upload(local, remote)`](#copy-files-from-your-machine) | Copies a file from your machine |
| [`files.download(remote, local)`](#copy-files-from-your-machine) | Copies a file to your machine |
| [`files.uploadDir(local, remote)`](#copy-folders) | Copies a folder from your machine |
| [`files.downloadDir(remote, local)`](#copy-folders) | Copies a folder to your machine |
| [`files.sync(local, remote)`](#sync-a-folder) | Uploads only the files that changed |
| [`files.url(path, method)`](#share-a-file-by-url) | Makes a short-lived URL to read or write one file |
| [`files.watch(path)`](#watch-for-changes) | Tells you when files in a folder change |

`box.write`, `box.read`, `box.readBytes`, `box.readStream` and `box.sync` are the same as the
`box.files` methods of the same name.

## Read and write

### Write a file

`files.write(path, data)` writes a file, replacing it if it exists. `data` is text, bytes or a
stream, so a large file never has to fit in memory.

```ts
import { Hermitbox } from 'hermitbox'

const hb = new Hermitbox()
const box = await hb.sandbox()

await box.files.write('data/config.json', JSON.stringify({ port: 3000 }))
await box.files.write('data/logo.png', new Uint8Array([137, 80, 78, 71]))
```

```python
import json

from hermitbox import Hermitbox

hb = Hermitbox()
box = hb.sandbox()

box.files.write('data/config.json', json.dumps({'port': 3000}))
box.files.write('data/logo.png', bytes([137, 80, 78, 71]))
```

```rust
use hermitbox::Hermitbox;

let hb = Hermitbox::new()?;
let sandbox = hb.sandbox().await?;

sandbox
    .files()
    .write("data/config.json", r#"{"port":3000}"#)
    .await?;
sandbox
    .files()
    .write("data/logo.png", vec![137u8, 80, 78, 71])
    .await?;
```

TypeScript takes a string, a `Uint8Array`, a `ReadableStream` or an async iterable of bytes. Python
takes `str`, `bytes` or an iterable of `bytes`. Rust takes `&str`, `String`, `&[u8]`, `Vec<u8>`,
`Bytes` or a `ByteStream`.

### Read a file

`files.read(path)` returns a file as text. `files.readBytes(path)` returns its bytes, and
`files.readStream(path)` returns a stream to read a large file piece by piece.

```ts
import { Hermitbox } from 'hermitbox'

const hb = new Hermitbox()
const box = await hb.sandbox('<sandbox-id>') // one with your app in it

const config = JSON.parse(await box.files.read('data/config.json'))
const logo = await box.files.readBytes('data/logo.png')
const stream = await box.files.readStream('data/big.log')
```

```python
import json

from hermitbox import Hermitbox

hb = Hermitbox()
box = hb.sandbox('<sandbox-id>')  # one with your app in it

config = json.loads(box.files.read('data/config.json'))
logo = box.files.read_bytes('data/logo.png')
for chunk in box.files.read_stream('data/big.log'):
    pass  # each chunk is bytes
```

```rust
use hermitbox::Hermitbox;

let hb = Hermitbox::new()?;
let sandbox = hb.get_sandbox("<sandbox-id>").await?; // one with your app in it

let config = sandbox.files().read("data/config.json").await?;
let logo = sandbox.files().read_bytes("data/logo.png").await?;
let stream = sandbox.files().read_stream("data/big.log").await?;
```

A path that doesn't exist fails with status 404. `readStream` returns a web `ReadableStream` in
TypeScript, an iterator of `bytes` in Python and a `ByteStream` in Rust.

Writing, reading, listing and reading what a file is also work while the sandbox is stopped or
asleep: the node reads its data directly, without waking it. Every other method on this page needs
it running.

## Folders

### List a folder

`files.list(path)` lists what a folder holds, one entry per file or folder. With no path it lists
the data directory itself.

```ts
import { Hermitbox } from 'hermitbox'

const hb = new Hermitbox()
const box = await hb.sandbox('<sandbox-id>') // one with your app in it

for (const entry of await box.files.list('app'))
  console.log(entry.kind, entry.name, entry.size)
```

```python
from hermitbox import Hermitbox

hb = Hermitbox()
box = hb.sandbox('<sandbox-id>')  # one with your app in it

for entry in box.files.list('app'):
    print(entry['kind'], entry['name'], entry['size'])
```

```rust
use hermitbox::Hermitbox;

let hb = Hermitbox::new()?;
let sandbox = hb.get_sandbox("<sandbox-id>").await?; // one with your app in it

for entry in sandbox.files().list("app").await? {
    println!("{} {} {}", entry.kind, entry.name, entry.size);
}
```

Each entry has:

| Field | Type | What it is |
| --- | --- | --- |
| `name` | string | Its name in the folder |
| `kind` | string | `file`, `directory` or `symlink` |
| `size` | number | Its size in bytes |
| `modified` | number | When it last changed, in seconds since 1970 |

### Read what a file is

`files.stat(path)` returns the same fields for one path. `files.exists(path)` returns `true` or
`false` and fails only for errors other than a missing path.

```ts
import { Hermitbox } from 'hermitbox'

const hb = new Hermitbox()
const box = await hb.sandbox()

if (await box.files.exists('app/package.json')) {
  const info = await box.files.stat('app/package.json')
  console.log(info.size)
}
```

```python
from hermitbox import Hermitbox

hb = Hermitbox()
box = hb.sandbox()

if box.files.exists('app/package.json'):
    info = box.files.stat('app/package.json')
    print(info['size'])
```

```rust
use hermitbox::Hermitbox;

let hb = Hermitbox::new()?;
let sandbox = hb.sandbox().await?;

if sandbox.files().exists("app/package.json").await? {
    let info = sandbox.files().stat("app/package.json").await?;
    println!("{}", info.size);
}
```

### Make, move and delete

`files.mkdir(path)` makes a folder and any parents it needs. `files.move(from, to)` moves or
renames a file or folder. `files.delete(path)` deletes a file or an empty folder.
`files.chmod(path, mode)` sets permission bits up to `0o777`.

```ts
import { Hermitbox } from 'hermitbox'

const hb = new Hermitbox()
const box = await hb.sandbox('<sandbox-id>') // one with your app in it

await box.files.mkdir('app/build/out')
await box.files.move('app/old.js', 'app/new.js')
await box.files.chmod('app/run.sh', 0o755)
await box.files.delete('app/new.js')
```

```python
from hermitbox import Hermitbox

hb = Hermitbox()
box = hb.sandbox('<sandbox-id>')  # one with your app in it

box.files.mkdir('app/build/out')
box.files.move('app/old.js', 'app/new.js')
box.files.chmod('app/run.sh', 0o755)
box.files.delete('app/new.js')
```

```rust
use hermitbox::Hermitbox;

let hb = Hermitbox::new()?;
let sandbox = hb.get_sandbox("<sandbox-id>").await?; // one with your app in it

let files = sandbox.files();
files.mkdir("app/build/out").await?;
files.move_entry("app/old.js", "app/new.js").await?;
files.chmod("app/run.sh", 0o755).await?;
files.delete("app/new.js").await?;
```

Rust names `move` `move_entry`, because `move` is a keyword. To delete a folder with files in it,
run `rm -r` with [`box.run`](commands.md#run-a-command).

## Search

### Find files by name

`files.find(pattern)` returns every path that matches a glob, such as `src/**/*.ts`.

```ts
import { Hermitbox } from 'hermitbox'

const hb = new Hermitbox()
const box = await hb.sandbox()

const tests = await box.files.find('app/**/*.test.ts')
```

```python
from hermitbox import Hermitbox

hb = Hermitbox()
box = hb.sandbox()

tests = box.files.find('app/**/*.test.ts')
```

```rust
use hermitbox::Hermitbox;

let hb = Hermitbox::new()?;
let sandbox = hb.sandbox().await?;

let tests = sandbox.files().find("app/**/*.test.ts").await?;
```

### Search inside files

`files.grep(pattern, { paths })` returns each line that matches a regular expression, in the files
and folders you name.

```ts
import { Hermitbox } from 'hermitbox'

const hb = new Hermitbox()
const box = await hb.sandbox('<sandbox-id>') // one with your app in it

const matches = await box.files.grep('TODO', { paths: ['app/src'] })
for (const { path, line, text } of matches) console.log(`${path}:${line} ${text}`)
```

```python
from hermitbox import Hermitbox

hb = Hermitbox()
box = hb.sandbox('<sandbox-id>')  # one with your app in it

matches = box.files.grep('TODO', paths=['app/src'])
for match in matches:
    print(f"{match['path']}:{match['line']} {match['text']}")
```

```rust
use hermitbox::Hermitbox;

let hb = Hermitbox::new()?;
let sandbox = hb.get_sandbox("<sandbox-id>").await?; // one with your app in it

let matches = sandbox.files().grep("TODO", &["app/src"]).await?;
for m in matches {
    println!("{}:{} {}", m.path, m.line, m.text);
}
```

### Replace text in files

`files.replace(pattern, text, { paths })` replaces every match of a regular expression with `text`
and returns how many it replaced. `text` is used as written: `$1` stays `$1`.

```ts
import { Hermitbox } from 'hermitbox'

const hb = new Hermitbox()
const box = await hb.sandbox('<sandbox-id>') // one with your app in it

const { replacements } = await box.files.replace('localhost', '0.0.0.0', {
  paths: ['app/config'],
})
```

```python
from hermitbox import Hermitbox

hb = Hermitbox()
box = hb.sandbox('<sandbox-id>')  # one with your app in it

result = box.files.replace('localhost', '0.0.0.0', paths=['app/config'])
print(result['replacements'])
```

```rust
use hermitbox::Hermitbox;

let hb = Hermitbox::new()?;
let sandbox = hb.get_sandbox("<sandbox-id>").await?; // one with your app in it

let replacements = sandbox
    .files()
    .replace("localhost", "0.0.0.0", &["app/config"])
    .await?;
```

Searches never follow a symbolic link out of the data directory, and a search that would read too
much fails instead of returning part of the answer.

## Your machine and the sandbox

### Copy files from your machine

`files.upload(localPath, remotePath)` copies a file from the machine your code runs on into the
sandbox, and `files.download(remotePath, localPath)` copies one back. Both stream, and both can
report progress.

```ts
import { Hermitbox } from 'hermitbox'

const hb = new Hermitbox()
const box = await hb.sandbox('<sandbox-id>') // one with your app in it

await box.files.upload('./dist/app.tar.gz', 'app.tar.gz', {
  onProgress: (bytes, total) => console.log(bytes, total),
})
await box.files.download('app/report.pdf', './report.pdf')
```

```python
from hermitbox import Hermitbox

hb = Hermitbox()
box = hb.sandbox('<sandbox-id>')  # one with your app in it

box.files.upload(
    './dist/app.tar.gz',
    'app.tar.gz',
    on_progress=lambda sent, total: print(sent, total),
)
box.files.download('app/report.pdf', './report.pdf')
```

```rust
use hermitbox::{Hermitbox, ProgressCallback};
use std::sync::Arc;

let hb = Hermitbox::new()?;
let sandbox = hb.get_sandbox("<sandbox-id>").await?; // one with your app in it

let progress: ProgressCallback = Arc::new(|sent, total| println!("{sent} {total:?}"));
sandbox
    .files()
    .upload("./dist/app.tar.gz", "app.tar.gz", Some(progress))
    .await?;
sandbox
    .files()
    .download("app/report.pdf", "./report.pdf", None)
    .await?;
```

The progress callback gets the bytes moved so far and the total when it is known.

### Copy folders

`files.uploadDir(localDir, remoteDir)` copies a folder and everything in it into the sandbox, and
`files.downloadDir(remoteDir, localDir)` copies one back. They take the same `onProgress` option.

```ts
import { Hermitbox } from 'hermitbox'

const hb = new Hermitbox()
const box = await hb.sandbox('<sandbox-id>') // one with your app in it

await box.files.uploadDir('./site', 'site')
await box.files.downloadDir('site/dist', './dist')
```

```python
from hermitbox import Hermitbox

hb = Hermitbox()
box = hb.sandbox('<sandbox-id>')  # one with your app in it

box.files.upload_dir('./site', 'site')
box.files.download_dir('site/dist', './dist')
```

```rust
use hermitbox::Hermitbox;

let hb = Hermitbox::new()?;
let sandbox = hb.get_sandbox("<sandbox-id>").await?; // one with your app in it

sandbox.files().upload_dir("./site", "site", None).await?;
sandbox.files().download_dir("site/dist", "./dist", None).await?;
```

A folder travels as one archive of files and empty folders. Links, devices and special permission
bits are refused, and an archive stops at 256 MiB or 100,000 entries.

### Sync a folder

`files.sync(localDir, remoteDir)` uploads the files in a local folder whose content differs from
the sandbox's copy, and skips the rest. It returns which files it uploaded and which were
unchanged. It never deletes a file in the sandbox.

```ts
import { Hermitbox } from 'hermitbox'

const hb = new Hermitbox()
const box = await hb.sandbox()

const { uploaded, unchanged } = await box.files.sync('./src', 'app/src')
console.log(`${uploaded.length} uploaded, ${unchanged.length} unchanged`)
```

```python
from hermitbox import Hermitbox

hb = Hermitbox()
box = hb.sandbox()

result = box.files.sync('./src', 'app/src')
print(len(result['uploaded']), 'uploaded')
```

```rust
use hermitbox::Hermitbox;

let hb = Hermitbox::new()?;
let sandbox = hb.sandbox().await?;

let result = sandbox.files().sync("./src", "app/src").await?;
println!("{} uploaded", result.uploaded.len());
```

Files are compared by SHA-256, so running it again after a small edit sends only that file.

## Share and watch

### Share a file by URL

`files.url(path, method)` returns a URL that reads (`GET`, the default) or writes (`PUT`) one file,
with no key, for up to a minute. Give it to a browser, `curl` or another service.

```ts
import { Hermitbox } from 'hermitbox'

const hb = new Hermitbox()
const box = await hb.sandbox('<sandbox-id>') // one with your app in it

const { url, expiresAt } = await box.files.url('app/report.pdf')
const upload = await box.files.url('inbox/data.csv', 'PUT')
```

```python
from hermitbox import Hermitbox

hb = Hermitbox()
box = hb.sandbox('<sandbox-id>')  # one with your app in it

grant = box.files.url('app/report.pdf')
upload = box.files.url('inbox/data.csv', 'PUT')
print(grant['url'], grant['expiresAt'])
```

```rust
use hermitbox::{FileUrlMethod, Hermitbox};

let hb = Hermitbox::new()?;
let sandbox = hb.get_sandbox("<sandbox-id>").await?; // one with your app in it

let grant = sandbox
    .files()
    .url("app/report.pdf", FileUrlMethod::Get)
    .await?;
let upload = sandbox
    .files()
    .url("inbox/data.csv", FileUrlMethod::Put)
    .await?;
```

`expiresAt` is when it stops working, in seconds since 1970. Anyone with the URL can use it until
then, so share it only where you would share the file.

### Watch for changes

`files.watch(path)` watches a folder and everything under it. It first gives `{ type: 'ready' }`,
then a `{ type: 'change', kind, paths }` for each change, with paths relative to the folder.

```ts
import { Hermitbox } from 'hermitbox'

const hb = new Hermitbox()
const box = await hb.sandbox('<sandbox-id>') // one with your app in it

for await (const event of box.files.watch('app/src')) {
  console.log(event)
}
```

```python
from hermitbox import Hermitbox

hb = Hermitbox()
box = hb.sandbox('<sandbox-id>')  # one with your app in it

for event in box.files.watch('app/src'):
    print(event)
```

```rust
use hermitbox::Hermitbox;
use futures_util::StreamExt; // futures-util in your Cargo.toml

let hb = Hermitbox::new()?;
let sandbox = hb.get_sandbox("<sandbox-id>").await?; // one with your app in it

let mut events = sandbox.files().watch("app/src").await?;
while let Some(event) = events.next().await {
    println!("{}", event?);
}
```

The watch ends when you stop reading or close the connection. A change marked `overflow: true`
means some changes were dropped; list the folder again to catch up.

## How it works

While the sandbox runs, file calls go through the edge to an agent inside it. While it is stopped
or asleep, reads and writes go to the node that keeps its data. Every path is opened one folder at
a time from the data directory, and a path that leaves it, through `..` or a symbolic link, is
refused.

## Next steps

- [Git](git.md): clone a repository into the sandbox.
- [Commands](commands.md): run what you uploaded.
- [Sandboxes](sandboxes.md): the `repo` option clones a repository when the sandbox is created.
