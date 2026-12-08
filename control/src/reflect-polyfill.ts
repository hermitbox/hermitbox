// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Loads the Reflect polyfill that @peculiar/x509 (through tsyringe) needs before it starts. An entry
 * point imports this first, because a compiled bundle can start modules in another order than
 * their imports.
 */
import 'reflect-metadata'
