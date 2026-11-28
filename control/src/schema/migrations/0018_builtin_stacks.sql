-- SPDX-License-Identifier: AGPL-3.0-only
ALTER TABLE templates ADD COLUMN stack jsonb;
--> statement-breakpoint
ALTER TABLE template_versions ADD COLUMN preview jsonb;
