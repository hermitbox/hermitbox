# Interpreter and tool measurements

How long a sandbox takes to start, wake, fork and restore, and how long its tools take to answer:
Python and JavaScript kernels, a browser, a desktop and SSH, each measured end to end. Every cohort here has 30 validated samples, and percentiles are
nearest-rank. Latency, memory and capacity for each tier as a whole are in [tiers.md](tiers.md).

## Waiting for a sandbox

Each row runs from a request through the TypeScript SDK and the public API to its first command's
answer, as a person's code waits for it. One local installation under the user preset, `process`
tier, on one x86_64 host with 4 vCPUs shared with other work and the node's state on a RAM-backed
file system. Each row has n=30. Every sample checks its command's output and starts at a random
point within a second, so the loop never falls into step with a timer.

| Path | p50 ms | p95 ms |
| --- | ---: | ---: |
| Create to first command | 134.2 | 152.9 |
| Wake through the API to first command | 91.2 | 108.5 |
| Wake by a connection to an exposed port, to its answer | 37.4 | 51.8 |
| The same, connecting the moment the sleep is answered | 55.2 | 62.8 |
| Snapshot, fork, and the fork's first command | 231.7 | 268.0 |
| Restore a snapshot to first command | 140.6 | 158.2 |

Of a create, control and the node take about 70 ms and the first command 15 to 25 ms. The rest
is the edge picking up the new route: the API answers once every edge can reach the sandbox, so
the first connection never meets a stale route. Control holds the edge's route ask until a
sandbox changes ([edge.md](edge.md)). Releases up to 0.3.4 had the edge ask once a second
instead, which added 0 to 1,000 ms to every row: on the same host, 0.3.4 took 434.2 / 1,024.5 ms
from create to first command and 433.3 / 1,050.6 ms from a wake to first command.

## Interpreter execution

A persistent kernel keeps Python running between calls, so only the first call pays for
start-up: `1+1` takes 13.1 ms at p50, against 1237.4 ms in a fresh process. These samples come from
one Linux x86_64 development host, through authenticated agent HTTP on loopback.

| Operation | Fresh process p50 / p90 ms | Persistent kernel p50 / p90 ms |
| --- | --- | --- |
| Minimal `1+1` | 1237.4 / 2428.3 | 13.1 / 30.7 |
| PNG chart | 1943.6 / 2733.0 | 435.8 / 559.0 |
| First execution after reusing `python()` | Unavailable | 16.5 / 32.7 |
| Restart and Jupyter-ready handshake | Unavailable | 3530.3 / 5345.8 |

Both p90 budgets hold: minimal execution below 50 ms, a chart below 1 second.

Both sides use CPython 3.12.14 and the same pinned scientific wheels. The baseline launches a
fresh Python process with NumPy, pandas and pyplot imported, timed directly at its supervisor with
no HTTP overhead, which favours the baseline. A fresh process has no kernel to reuse or restart, so
those rows have no baseline.

CPU and database checks ran on the same host. These are observations, not a capacity claim for a
dedicated machine.

The deployment cohort goes through the real control and edge. Its sandboxes request four default
units (one CPU core, 2 GiB), and the collector sets them explicitly, so no budget below depends on
an unstated CPU quota.

| Operation | n | p50 ms | p90 ms |
| --- | --- | --- | --- |
| First run after `python()` on a warm-template clone | 30 | 5.8 | 6.2 |
| Minimal `1+1`, loopback | 30 | 5.1 | 5.7 |
| PNG chart, loopback | 30 | 156.4 | 162.0 |
| Restart and ready handshake, loopback | 30 | 1621.3 | 1651.6 |

The first-run timer starts after `python()` opens the warmed kernel, so it leaves out sandbox
creation. With one default unit instead of four, the minimal loopback p90 is 81.6 ms, over the
50 ms budget.

## Native tools

From a warm template, a new desktop returns its first screenshot in 751.7 ms at p50. The native deployment suite times create to first PNG for the desktop and the browser,
through the real control and edge, at four default units (one CPU core, 2 GiB). Browser time
includes starting its local deterministic page server and rendering the page.

| Operation | n | p50 ms | p90 ms |
| --- | --- | --- | --- |
| Desktop warm create to first PNG | 30 | 751.7 | 774.9 |
| Browser warm create to rendered-page PNG | 30 | 1859.6 | 2000.3 |

These are end-to-end observations, not local X11 or standalone Chromium timings, and native
images have no absolute latency budget. The same deployment case checks desktop input and noVNC,
raw SSH wake and revocation, real Mountpoint and rclone reads and writes, a read-only refusal,
browser CDP, chroot denial for ordinary commands, and both SDKs.

## Browser engines

The browser serves Chromium's headless shell by default, Lightpanda when it is opened with
`engine: 'lightpanda'`, or Kitesurf, an experimental engine on workerd, with `engine: 'kitesurf'`
from the `browser-kitesurf` template
([choose a browser engine](../guides/browser-and-desktop.md#choose-a-browser-engine)). Each sample
creates a sandbox from the engine's warm template, starts a local page server, opens the browser
on one engine and loads that page over CDP through the edge, with Playwright's CDP client, then
takes its PNG where the engine renders one. The engines rotate which goes first.

| Operation, p50 / p95 | n | Chromium | Lightpanda | Kitesurf |
| --- | --- | --- | --- | --- |
| Create to rendered PNG | 30 | 1751.4 / 2363.6 ms | no pixels | 3365.3 / 3939.8 ms |
| Create to first page | 30 | 1666.0 / 2302.9 ms | 1707.8 / 1924.6 ms | 3254.6 / 3755.4 ms |
| `box.browser()` to first page | 30 | 552.5 / 663.5 ms | 208.0 / 252.9 ms | 2026.5 / 2223.1 ms |
| Engine memory once connected | 30 | 155.0 / 155.7 MiB | 15.9 / 15.9 MiB | 366.4 / 367.4 MiB |
| Engine memory with one page open | 30 | 189.1 / 189.9 MiB | 21.4 / 21.4 MiB | 407.3 / 408.5 MiB |
| Engine memory after five pages | 30 | 188.5 / 189.2 MiB | 22.1 / 22.2 MiB | 418.6 / 421.4 MiB |

Memory is the proportional set size (PSS) of the engine's processes: Chromium runs seven,
Lightpanda one, and Kitesurf one workerd. Lightpanda opens a page in about 38% of Chromium's time
and holds it in about a ninth of the memory. Kitesurf is the slowest and largest of the three:
2.0 s from `box.browser()` to first page, and about 366 MiB before any page, close to upstream's
own figure of about 350 MiB at idle (its 419 MiB after five pages is below the 550 MiB upstream
gives after it runs pages, with this suite's small page). Creating the sandbox takes most of create to first page, so
the gaps there are smaller.

For comparison, the measurements above give Chromium's browser 1721.1 ms at p50 from creation to
a rendered PNG on the container tier and 8949.9 ms on the process tier, and 1859.6 ms from a
warm template, each with its own page and harness.

Each engine starts on its first use: started at boot instead, Chromium measured 1798.2 / 1983.2 ms
(p50 / p90) from create to first page, and every Lightpanda sandbox carried Chromium's memory.

These samples come from one Linux x86_64 development host (4 CPUs, 15.7 GiB, Docker 29.9.3 on
cgroup v1), through the real control and edge, at four default units. They are observations, not a
capacity claim.

## Startup by tool

These timers start before the sandbox exists and end at the first validated result, through the
real control and edge, routing and kernel start-up included. Thirty fresh sandboxes per tool:

| Operation from sandbox creation | n per collected tier | Container p50 ms | Container p90 ms | Process p50 ms | Process p90 ms |
| --- | --- | --- | --- | --- | --- |
| Python kernel to chart PNG | 30 | 1661.3 | 1791.5 | 10903.2 | 11443.0 |
| JavaScript kernel to chart PNG | 30 | 742.6 | 796.2 | 7922.2 | 8042.6 |
| Browser to rendered-page PNG | 30 | 1721.1 | 1767.4 | 8949.9 | 9028.5 |
| Desktop to screenshot PNG | 30 | 739.6 | 846.3 | 8959.8 | 9056.8 |
| SSH command and lease revocation | 30 | — | — | 8970.6 | 9006.4 |

PNG timers end once the first returned image is validated. Browser timing includes its own HTTP
page-server startup. SSH timing includes writing the marker file, creating the lease, running the
real OpenSSH command, observing running state and revoking the lease; it ends before sandbox
deletion. There is no container SSH cohort. Percentiles use nearest ranks 15 and 27 of each
sorted thirty-sample cohort.

Images, templates and the native bundle are cached before timing, but each fresh process
supervisor still verifies its bundle's complete inventory. Both tiers request four default units:
containers enforce one CPU core and 2 GiB, while the process tier's CPU and memory guarantees are
off.

The tiers run on separate hosted runners, and the process tier's cohorts on three runners at once,
each cohort whole on one; their report is joined only when the runners' host facts agree. The
process tier runs as an ordinary installed account on x86_64 with host glibc 2.39, Landlock ABI 8
and no engine access. It is driven through TypeScript, the CLI and both Python SDK modes over the
HTTP-only edge.

On the container tier, the interpreter execution budgets hold in the same run: minimal p90
3.8 ms and chart p90 111.9 ms, with the clock points and limits of the deployment cohort above.

## How this is tested

- [The interpreter collector](../../agent/examples/kernel-bench.rs) executes and validates every
  sample, with the same TCP_NODELAY setting as the real bootstrap.
- The deployment cohort runs in [the end-to-end suite](../../control/e2e/interpreter.e2e.test.ts).
  CI uploads every observation as `interpreter-measurements` and prints p50 and p90 in the job
  summary.
- The native deployment suite's report is uploaded as `native-tools-measurements`, with p50 and
  p90 in the job summary. The browser engine cohort is in the
  [same suite](../../control/e2e/native-tools.e2e.test.ts), uploaded beside it as
  `browser-engine-measurements.json`.
