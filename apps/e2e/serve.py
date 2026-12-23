"""Serve isolated notebooks using the installed fixture wheel."""

import json
import os
import sys
from pathlib import Path
from tempfile import TemporaryDirectory

import nbformat
from jupyterlab.handlers.announcements import NeverCheckForUpdate
from jupyterlab.labapp import LabApp

NOTEBOOKS = {
    "production": [
        """from IPython.display import display
from e2e_widget import SecondBuild, Widget, traffic
first = Widget(label="first")
second = Widget(label="second")
other = SecondBuild(label="other")
display(first, first, second, other)""",
        """import json
assert all(widget.bundle_status["state"] == "ready" for widget in (first, second, other))
shared = traffic([first, second])
assert len(shared["requests"]) == len(set(shared["requests"])) == len(other.requests) == 3
print("TRANSPORT", json.dumps(shared))""",
        """first.close()
second.close()
other.close()
print("CLOSED")""",
        """again = [Widget(label="again-1"), Widget(label="again-2"), SecondBuild(label="again-3")]
display(*again)""",
        """assert traffic(again) == {"requests": [], "bytes": 0}
for widget in again:
    widget.close()
print("REUSED")""",
    ],
    "disposal": [
        """from IPython.display import display
from e2e_widget import SecondBuild, Widget, traffic
loader = Widget(label="loader")
survivor = Widget(label="survivor")
display(loader, survivor)""",
        """loader_requests = list(loader.requests)
loader.close()
print("LOADER CLOSED")""",
        """assert len(loader_requests) == 2 and len(survivor.requests) == 1
assert survivor.bundle_status == {"state": "ready"}
print("HANDED OVER")""",
        """leaving = SecondBuild(label="leaving", silent=True)
staying = SecondBuild(label="staying")
display(leaving, staying)
leaving.close()""",
        """assert staying.bundle_status == {"state": "ready"}
assert len(staying.requests) == len(set(staying.requests))
print("FAILED OVER")""",
    ],
    "silent": [
        """from IPython.display import display
from e2e_widget import Widget
silent = Widget(label="silent", silent=True)
live = [Widget(label=f"live-{index}") for index in range(4)]
display(silent, *live)""",
        """from collections import Counter
answered = Counter(path for widget in live for path in widget.requests)
assert set(answered.values()) == {1}, answered
print("OVERTAKEN")""",
    ],
    "kernel-a": [
        """from IPython.display import display
from e2e_widget import Widget
a = Widget(label="kernel-a")
display(a)""",
    ],
    "kernel-b": [
        """from IPython.display import display
from e2e_widget import Widget
b = Widget(label="kernel-b")
display(b)""",
        """print("KERNEL B", len(b.requests), b.bundle_status["state"])""",
    ],
    "failures": [
        """from IPython.display import display
from e2e_widget import BrokenBuild, SecondBuild, Widget
failures = [
    SecondBuild(label="transport", fault="transport"),
    BrokenBuild(label="evaluate-1"),
    BrokenBuild(label="evaluate-2"),
    Widget(label="initialize", fault="initialize"),
    Widget(label="render", fault="render"),
]
healthy = Widget(label="healthy")
for widget in [*failures, healthy]:
    display(widget)
headless = Widget(label="headless", fault="initialize")
print("FAILURES CREATED")""",
        """import asyncio
async def failed(widget):
    changed = asyncio.Event()
    def observe(change):
        if change["new"]["state"] == "error":
            changed.set()
    widget.observe(observe, names="bundle_status")
    try:
        observe({"new": widget.bundle_status})
        await asyncio.wait_for(changed.wait(), 10)
        error = widget.bundle_status["error"]
        assert error["message"].startswith("fixture")
        assert error["stack"]
        print("ERROR", widget.label, error["phase"], error["message"])
    finally:
        widget.unobserve(observe, names="bundle_status")
await asyncio.gather(*(failed(widget) for widget in [*failures, headless]))
assert healthy.bundle_status == {"state": "ready"}
print("OTHERS UNAFFECTED")""",
        """for widget in [*failures, headless, healthy]:
    widget.close()
print("FAILURES CLOSED")""",
    ],
    "development": [
        """from IPython.display import display
from e2e_widget import DevWidget
live = DevWidget(label="live")
stalled = DevWidget(label="stalled", fault="stall")
display(live, stalled)""",
        """assert live.bundle_status["state"] == stalled.bundle_status["state"] == "ready"
print("DEVELOPMENT READY")""",
        """live.close()
stalled.close()
print("DEVELOPMENT CLOSED")""",
    ],
    "scale": [
        """from IPython.display import display
from e2e_widget import Widget, traffic
size = 1
widgets = [Widget(label=f"scale-{index}") for index in range(size)]
display(*widgets)""",
        """import json
assert all(widget.bundle_status["state"] == "ready" for widget in widgets)
print("SCALE", json.dumps(traffic(widgets)))""",
    ],
}


with TemporaryDirectory(prefix="anywidget-bundle-jupyter-") as directory:
    root = Path(directory)
    kernel = root / "data/kernels/bundle-e2e"
    kernel.mkdir(parents=True)
    (kernel / "kernel.json").write_text(
        json.dumps(
            {
                "argv": [sys.executable, "-m", "ipykernel_launcher", "-f", "{connection_file}"],
                "display_name": "Bundle E2E",
                "language": "python",
            }
        ),
        encoding="utf-8",
    )
    config = root / "config/labconfig"
    config.mkdir(parents=True)
    (config / "page_config.json").write_text(
        json.dumps(
            {
                "disabledExtensions": {
                    "@jupyterlab/debugger-extension": True,
                    "@jupyterlab/notebook-extension:language-server": True,
                }
            }
        ),
        encoding="utf-8",
    )
    notebooks = root / "notebooks"
    notebooks.mkdir()
    scale = NOTEBOOKS.pop("scale")
    for size in (1, 20):
        NOTEBOOKS[f"scale-{size}"] = [cell.replace("size = 1", f"size = {size}") for cell in scale]
    for name, cells in NOTEBOOKS.items():
        notebook = nbformat.v4.new_notebook(
            cells=[nbformat.v4.new_code_cell(cell) for cell in cells],
            metadata={
                "kernelspec": {
                    "name": "bundle-e2e",
                    "display_name": "Bundle E2E",
                    "language": "python",
                }
            },
        )
        nbformat.write(notebook, notebooks / f"{name}.ipynb")
    os.environ.update(
        JUPYTER_CONFIG_DIR=str(root / "config"),
        JUPYTER_DATA_DIR=str(root / "data"),
        JUPYTER_RUNTIME_DIR=str(root / "runtime"),
    )
    LabApp.launch_instance(
        check_for_updates_class=NeverCheckForUpdate,
        news_url=None,
        argv=[
            "--no-browser",
            "--ServerApp.ip=127.0.0.1",
            "--ServerApp.port=27354",
            "--ServerApp.port_retries=0",
            "--IdentityProvider.token=",
            f"--ServerApp.root_dir={notebooks}",
            f"--LabApp.user_settings_dir={root / 'settings'}",
            f"--LabApp.workspaces_dir={root / 'workspaces'}",
        ],
    )
