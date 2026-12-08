-- SPDX-License-Identifier: AGPL-3.0-only
ALTER TABLE "fleet_nodes" ADD COLUMN "tiers_off" jsonb DEFAULT '{}'::jsonb NOT NULL;
