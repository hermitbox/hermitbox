-- SPDX-License-Identifier: AGPL-3.0-only
CREATE TABLE sandbox_gateway_observations (
  sandbox text PRIMARY KEY REFERENCES sandboxes(id) ON DELETE CASCADE,
  truncated boolean NOT NULL DEFAULT false
);
CREATE TABLE sandbox_gateway_destinations (
  sandbox text NOT NULL REFERENCES sandbox_gateway_observations(sandbox) ON DELETE CASCADE,
  host text NOT NULL,
  service text NOT NULL,
  outcome text NOT NULL,
  last_seen_ms bigint NOT NULL,
  PRIMARY KEY (sandbox, host, service, outcome)
);
