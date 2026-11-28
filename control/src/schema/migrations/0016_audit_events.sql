-- SPDX-License-Identifier: AGPL-3.0-only
CREATE TABLE audit_events (
  id bigserial PRIMARY KEY,
  at timestamptz NOT NULL DEFAULT clock_timestamp(),
  actor text NOT NULL,
  key_id text,
  project text,
  sandbox text,
  target_key_id text,
  method text NOT NULL,
  route text NOT NULL,
  source inet,
  status smallint
);
CREATE INDEX audit_events_project_id ON audit_events (project, id DESC);
CREATE INDEX audit_events_at ON audit_events (at);
