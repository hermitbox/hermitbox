// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
//
// SPDX-License-Identifier: AGPL-3.0-only

/** The timestamp columns every table writes the same way: with a time zone, set on insert. */
import { timestamp } from 'drizzle-orm/pg-core'

export const ts = (name: string) => timestamp(name, { withTimezone: true })
export const createdAt = () => ts('created_at').notNull().defaultNow()
export const updatedAt = () => ts('updated_at').notNull().defaultNow()
