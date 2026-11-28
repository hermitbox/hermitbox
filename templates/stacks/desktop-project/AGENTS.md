# Desktop notes

Open the native desktop session with the SDK's `box.desktop()`. The Notes window edits `notes.txt`. Use Save or Ctrl+S to write it. The sandbox preview shows the saved text. Edits made directly to a clean `notes.txt` also appear in the window.

Use `box.desktop.screenshot()`, `box.desktop.click()`, `box.desktop.type()` and `box.desktop.key()` for interactive control. The SDK supplies an expiring noVNC session URL. The project note preview is served separately on port 8000.

The template launches `.hermitbox/desktop/python/bin/python3 desktop.py` with the display, tool directory, Xauthority and private ports set by the sandbox agent. Run `.hermitbox/desktop/python/bin/python3 -m py_compile desktop.py editor.py` to check changes.
