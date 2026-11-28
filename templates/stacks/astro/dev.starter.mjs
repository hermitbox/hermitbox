// SPDX-License-Identifier: Apache-2.0
import { dev } from 'astro'

// The foreground server belongs to this sandbox even when a coding agent launches it.
await dev()
