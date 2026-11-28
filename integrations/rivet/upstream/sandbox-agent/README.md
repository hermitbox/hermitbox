<!-- SPDX-License-Identifier: Apache-2.0 -->

# Prepared sandbox-agent patch

Adds the current SandboxProvider contract, package subpath, deployment guide and Vitest unit case
to sandbox-agent. No upstream submission has been made.

Base: `f28965688227b981aae908a88b4a96770cf45e6f`. Apply `change.patch` in a clean checkout:

```sh
# Check that this directory's change.patch applies, then apply it.
git apply --check <patch-file>
git apply <patch-file>
```

## How this is tested

The prepared-patch checker applies both patches, typechecks both added modules and bundles them
against the exact public sources.

The sandbox-agent provider Vitest case passes with its public lock's Vitest 3.2.7; the new
agentOS case and its existing provider-boundary case pass with that project's Vitest 2.1.9.
Ephemeral test dependencies are used. The agentOS test resolves `sandbox-agent/hermitbox` to the
prepared provider source until that dependent upstream export is released.

CI passes real container acceptance through the built agentOS patch, and the warmed sandbox-agent
template through the built public provider.
