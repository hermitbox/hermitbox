// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: AGPL-3.0-only
import {
  CODING_AGENT_GROUPS,
  registerCodingAgentTests,
} from './coding-agents-runner.ts'

registerCodingAgentTests(CODING_AGENT_GROUPS[1] ?? [])
