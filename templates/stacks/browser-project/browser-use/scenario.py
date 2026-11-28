# SPDX-License-Identifier: Apache-2.0
"""Run one fixed browser-use check against the project's own page."""
import asyncio
import base64
import json
import os
import sys
import tempfile
from pathlib import Path
from urllib.parse import urlsplit

from browser_use import Browser


def check_page(url):
    from browser_harness import helpers

    tab = helpers.new_tab(url)
    try:
        helpers.wait_for_element('button', visible=True)
        x, y = helpers.js("""(() => {
          const box = document.querySelector('button').getBoundingClientRect();
          return [box.x + box.width / 2, box.y + box.height / 2];
        })()""")
        helpers.click_at_xy(x, y)
        with tempfile.TemporaryDirectory() as directory:
            screenshot = Path(directory, 'page.png')
            helpers.capture_screenshot(str(screenshot))
            return {
                'heading': helpers.js("document.querySelector('h1').textContent"),
                'count': helpers.js("document.querySelector('output').textContent"),
                'screenshot': base64.b64encode(screenshot.read_bytes()).decode('ascii'),
            }
    finally:
        helpers.close_tab(tab)


async def main():
    endpoint, page = sys.argv[1:]
    if urlsplit(endpoint).hostname != '127.0.0.1' or urlsplit(page).hostname != '127.0.0.1':
        raise ValueError('The project requires its local browser and sample page')
    browser = Browser(cdp_url=endpoint, allowed_domains=['127.0.0.1'])
    try:
        os.environ.update(await browser.start())
        result = await asyncio.to_thread(check_page, page)
        print(json.dumps(result))
    finally:
        await browser.stop()


if __name__ == '__main__':
    asyncio.run(main())
