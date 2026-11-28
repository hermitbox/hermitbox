# SPDX-License-Identifier: Apache-2.0
"""Execute the starter notebook with Jupyter's native kernel during preparation."""
import unittest
from pathlib import Path

import nbformat
from nbclient import NotebookClient


class NotebookTest(unittest.TestCase):
    def test_stock_data_generates_the_summary_and_chart(self):
        root = Path(__file__).resolve().parent / "project"
        notebook = nbformat.read(root / "analysis.ipynb", as_version=4)
        checked = NotebookClient(notebook, timeout=60, kernel_name="python3").execute(cwd=str(root))
        outputs = [output for cell in checked.cells for output in cell.get("outputs", [])]
        self.assertTrue(any(output.get("text", "").strip() == "Total units: 20" for output in outputs))
        self.assertTrue(any("image/png" in output.get("data", {}) for output in outputs))


if __name__ == "__main__":
    unittest.main()
