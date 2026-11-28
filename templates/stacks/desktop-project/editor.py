# SPDX-License-Identifier: Apache-2.0
"""Edit the same project note that the preview serves."""
from pathlib import Path
import tkinter as tk
from tkinter import ttk

note = Path("notes.txt")
root = tk.Tk(className="HermitboxNotes")
root.title("Hermitbox Desktop Notes")
root.geometry("800x520+40+40")
area = tk.Text(root, wrap="word", undo=True, padx=14, pady=12)
area.pack(fill="both", expand=True)
bar = ttk.Frame(root, padding=6)
bar.pack(fill="x")
message = tk.StringVar()
ttk.Label(bar, textvariable=message).pack(side="left")
saved = None


def reload_note():
    global saved
    saved = note.read_text(encoding="utf-8")
    area.delete("1.0", "end")
    area.insert("1.0", saved)
    area.edit_modified(False)
    message.set("notes.txt")


def save(_event=None):
    global saved
    if note.read_text(encoding="utf-8") != saved:
        message.set("The file changed on disk. Reload it before saving.")
        return "break"
    text = area.get("1.0", "end-1c")
    note.write_text(text, encoding="utf-8")
    saved = text
    area.edit_modified(False)
    message.set("Saved notes.txt")
    return "break"


def select_all(_event):
    area.tag_add("sel", "1.0", "end-1c")
    return "break"


def refresh():
    if note.read_text(encoding="utf-8") != saved:
        if area.edit_modified():
            message.set("The file changed on disk.")
        else:
            reload_note()
    root.after(400, refresh)


ttk.Button(bar, text="Save", command=save).pack(side="right")
ttk.Button(bar, text="Reload", command=reload_note).pack(side="right")
area.bind("<Control-a>", select_all)
root.bind("<Control-s>", save)
root.protocol("WM_DELETE_WINDOW", root.iconify)
reload_note()
area.focus_set()
refresh()
root.mainloop()
