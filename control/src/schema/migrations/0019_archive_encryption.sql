-- SPDX-License-Identifier: AGPL-3.0-only
ALTER TABLE "fleet_archives" ADD COLUMN "encryption_algorithm" text;
--> statement-breakpoint
ALTER TABLE "fleet_archives" ADD COLUMN "encryption_key_id" text;
