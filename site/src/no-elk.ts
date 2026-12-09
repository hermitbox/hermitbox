// SPDX-License-Identifier: AGPL-3.0-only
// Stands in for elkjs (EPL-2.0 OR GPL-3.0-or-later) in the docs' Mermaid bundle, which takes no
// copyleft code (astro.config.ts). Mermaid loads it only for a diagram that asks for an ELK
// layout; that diagram fails to draw, and its page shows the source in its frame instead.
export default class NoElk {
  constructor() {
    throw new Error('The docs leave out ELK layouts; use the default layout')
  }
}
