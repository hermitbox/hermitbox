# SPDX-License-Identifier: AGPL-3.0-only
"""Run websockify without request logging: WebSocket capability URLs must never enter logs."""
import logging
from websockify.websocketproxy import websockify_init
logging.disable(logging.CRITICAL)
websockify_init()
