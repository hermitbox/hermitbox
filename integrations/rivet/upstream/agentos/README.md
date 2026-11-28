<!-- SPDX-License-Identifier: Apache-2.0 -->

# Prepared agentOS patch

Adds the existing external sandboxAgentProvider process and filesystem boundary to agentOS. No
upstream submission has been made.

Base: public commit `4662e362fb93adcfbfc86bfd51b51855d463f371`. Apply `change.patch` in a clean
checkout:

```sh
# Check that this directory's change.patch applies, then apply it.
git apply --check <patch-file>
git apply <patch-file>
```

## How this is tested

The prepared-patch checker applies both dependent patches, typechecks their added modules and
bundles them against those public sources.

Local validation passes the new agentOS provider and existing boundary cases with the public
lock's Vitest 2.1.9, and the sandbox-agent provider case with its public lock's Vitest 3.2.7.
Ephemeral test dependencies are used, and `sandbox-agent/hermitbox` resolves to the dependent
prepared provider source.

CI runs real container acceptance through the built public adapters.
