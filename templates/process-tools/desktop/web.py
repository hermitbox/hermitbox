# SPDX-License-Identifier: AGPL-3.0-only
"""Run maintained websockify without logging capability URLs."""
import logging
from websockify.websocketproxy import websockify_init

logging.disable(logging.CRITICAL)
websockify_init()
