-- SPDX-License-Identifier: AGPL-3.0-only
ALTER TABLE edges ADD COLUMN features jsonb NOT NULL DEFAULT '[]'::jsonb;
