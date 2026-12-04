// SPDX-License-Identifier: AGPL-3.0-only
/** jmp imports uuid/v4, a path current uuid no longer exports; uuid's own v4 serves it. */
module.exports = require('uuid').v4
