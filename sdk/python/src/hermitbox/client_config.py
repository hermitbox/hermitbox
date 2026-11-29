# SPDX-License-Identifier: Apache-2.0
"""Read the public API URL and key the installer saved for this user, as the TypeScript SDK and
the CLI do. Only reading lives here; the CLI's installer writes the file."""
import json
import os
import stat
from urllib.parse import urlsplit

CLIENT_FILE = os.path.join('hermitbox', 'client.json')


def client_config_candidates(env=None, home=None):
    """Where a client looks, in order: HERMITBOX_CONFIG alone, else an absolute XDG_CONFIG_HOME's
    file, then ~/.config's (sudo usually drops XDG_CONFIG_HOME)."""
    env = os.environ if env is None else env
    home = os.path.expanduser('~') if home is None else home
    if 'HERMITBOX_CONFIG' in env:
        return [env['HERMITBOX_CONFIG']]
    xdg = env.get('XDG_CONFIG_HOME')
    base = xdg if xdg and os.path.isabs(xdg) else os.path.join(home, '.config')
    first = os.path.join(base, CLIENT_FILE)
    fallback = os.path.join(home, '.config', CLIENT_FILE)
    return [first] if first == fallback else [first, fallback]


def _parse(value):
    if (
        not isinstance(value, dict)
        or set(value) != {'url', 'key'}
        or not isinstance(value['url'], str)
        or not isinstance(value['key'], str)
        or not value['key']
    ):
        raise ValueError('Invalid CLI credentials')
    url = urlsplit(value['url'])
    if url.scheme not in ('http', 'https') or url.username or url.password:
        raise ValueError('Invalid CLI API URL')
    return {'url': value['url'], 'key': value['key']}


def _read(path):
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    except FileNotFoundError:
        return None
    with os.fdopen(fd, 'r', encoding='utf-8') as file:
        info = os.fstat(file.fileno())
        if (
            not stat.S_ISREG(info.st_mode)
            or info.st_uid != os.getuid()
            or info.st_mode & 0o077
        ):
            raise ValueError('CLI credentials must be an owner-only regular file')
        return _parse(json.load(file))


def read_client_config(path=None, env=None, home=None):
    """The saved credentials, or None when none are saved."""
    for candidate in [path] if path is not None else client_config_candidates(env, home):
        config = _read(candidate)
        if config:
            return config
    return None


def resolve_credentials(url=None, key=None, env=None):
    """What the caller passed, then HERMITBOX_API_URL and HERMITBOX_API_KEY, then the saved file.
    A saved key is used only for the saved URL."""
    env = os.environ if env is None else env
    url = url if url is not None else env.get('HERMITBOX_API_URL')
    key = key if key is not None else env.get('HERMITBOX_API_KEY')
    if key:
        return url, key
    saved = read_client_config(env=env)
    url = url if url is not None else (saved or {}).get('url')
    return url, saved['key'] if saved and saved['url'] == url else None
