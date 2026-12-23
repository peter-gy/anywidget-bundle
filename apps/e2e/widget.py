"""Installed consumer fixture for the bundle transport and lifecycle."""

from pathlib import Path

import traitlets

from anywidget_bundle import Bundle, BundledWidget

BUILDS = Path(__file__).parent / "static"


class Widget(BundledWidget):
    """Records the module requests that its kernel answers."""

    bundle = Bundle(BUILDS / "first")
    label = traitlets.Unicode().tag(sync=True)
    fault = traitlets.Unicode().tag(sync=True)

    def __init__(self, **kwargs):
        self.requests = []
        self.source_bytes = 0
        # A silent widget stands for a channel whose kernel no longer answers.
        self.silent = kwargs.pop("silent", False)
        super().__init__(**kwargs)
        self.on_msg(self.ping)

    def ping(self, _, content, buffers):
        if content.get("type") == "fixture:ping":
            self.send({"type": "fixture:pong"})

    def _handle_bundle_message(self, _widget, content, _buffers):
        if content.get("type") == "anywidget-bundle:request":
            if content["path"] is not None:
                self.requests.append(content["path"])
            if self.silent:
                return
            if self.fault == "transport":
                response = {**content, "type": "anywidget-bundle:response"}
                response["error"] = {"code": "fixture", "message": "fixture transport failed"}
                self.send(response)
                return
        super()._handle_bundle_message(_widget, content, _buffers)

    def send(self, content, buffers=None):
        if content.get("type") == "anywidget-bundle:response":
            self.source_bytes += sum(len(buffer) for buffer in buffers or [])
        super().send(content, buffers=buffers)


class SecondBuild(Widget):
    bundle = Bundle(BUILDS / "second")


class BrokenBuild(Widget):
    bundle = Bundle(BUILDS / "broken")


class DevWidget(Widget):
    bundle = Bundle(BUILDS / "first", dev_server_env="BUNDLE_E2E_VITE")


def traffic(widgets):
    """Total the modules that a group of widgets transferred."""

    return {
        "requests": sorted(path for widget in widgets for path in widget.requests),
        "bytes": sum(widget.source_bytes for widget in widgets),
    }
