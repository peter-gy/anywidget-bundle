from __future__ import annotations

import hashlib
import json
import pathlib
from collections.abc import Mapping, Sequence
from typing import Any

import pytest

from anywidget_bundle import (
    Bundle,
    BundleArtifactError,
    BundledWidget,
)

_APP_SOURCE = "export default { render() {} };"
_BUNDLE_ID = "a" * 64
_DIGEST = "0" * 64


class _RecordingWidget(BundledWidget):
    sent: list[tuple[dict[str, Any], list[bytes]]]

    def __init__(self, *args: Any, **kwargs: Any) -> None:
        self.sent = []
        super().__init__(*args, **kwargs)

    def send(
        self,
        content: dict[str, Any],
        buffers: Sequence[bytes | bytearray | memoryview] | None = None,
    ) -> None:
        self.sent.append((content, [bytes(buffer) for buffer in buffers or []]))


def _write_bundle(
    static_dir: pathlib.Path,
    *,
    entry: str = "index.js",
    app: str = "chunks/app.js",
    style: str | None = "widget.css",
    sources: Mapping[str, str] | None = None,
    bundle_id: str = _BUNDLE_ID,
) -> None:
    static_dir.mkdir(parents=True, exist_ok=True)
    entry_path = static_dir.joinpath(*entry.split("/"))
    entry_path.parent.mkdir(parents=True, exist_ok=True)
    entry_path.write_text(f'const id = "{bundle_id}";', encoding="utf-8")
    if style is not None:
        style_path = static_dir.joinpath(*style.split("/"))
        style_path.parent.mkdir(parents=True, exist_ok=True)
        style_path.write_text(".widget {}", encoding="utf-8")

    module_sources = {app: _APP_SOURCE} if sources is None else sources
    for module_path, source in module_sources.items():
        module = static_dir.joinpath(*module_path.split("/"))
        module.parent.mkdir(parents=True, exist_ok=True)
        module.write_bytes(source.encode())

    manifest: dict[str, object] = {
        "version": 2,
        "id": bundle_id,
        "entry": entry,
        "style": style,
        "app": app,
        "modules": {
            path: hashlib.sha256(source.encode()).hexdigest()
            for path, source in module_sources.items()
        },
    }
    (static_dir / "anywidget.json").write_text(
        json.dumps(manifest),
        encoding="utf-8",
    )


def _widget_class_for_static_dir(
    static_dir: pathlib.Path,
    *,
    include_bundle_css: bool = True,
) -> type[_RecordingWidget]:
    bundle_config = Bundle(static_dir=static_dir)
    include_css = include_bundle_css

    class StaticWidget(_RecordingWidget):
        bundle = bundle_config
        include_bundle_css = include_css

    return StaticWidget


def _request(
    widget: _RecordingWidget,
    module_path: object = "chunks/app.js",
    *,
    request_id: object = "request-1",
    version: object = 2,
) -> tuple[dict[str, Any], list[bytes]]:
    widget._handle_custom_msg(
        {
            "type": "anywidget-bundle:request",
            "version": version,
            "id": request_id,
            "path": module_path,
        },
        [],
    )
    return widget.sent[-1]


def test_bundle_returns_manifest_assets(tmp_path: pathlib.Path) -> None:
    static_dir = tmp_path / "static"
    _write_bundle(static_dir)

    esm, css = Bundle(static_dir=static_dir).anywidget_assets()

    assert esm == static_dir / "index.js"
    assert css == static_dir / "widget.css"


def test_bundle_validates_every_manifest_module(tmp_path: pathlib.Path) -> None:
    static_dir = tmp_path / "static"
    _write_bundle(
        static_dir,
        sources={
            "chunks/app.js": _APP_SOURCE,
            "chunks/lazy.js": "export const lazy = true;",
        },
    )
    (static_dir / "chunks" / "lazy.js").unlink()

    with pytest.raises(BundleArtifactError, match=r"missing: chunks/lazy\.js"):
        Bundle(static_dir=static_dir).validate()


def test_bundled_widget_validates_the_complete_graph_before_initializing(
    tmp_path: pathlib.Path,
) -> None:
    static_dir = tmp_path / "static"
    _write_bundle(
        static_dir,
        sources={
            "chunks/app.js": _APP_SOURCE,
            "chunks/lazy.js": "export const lazy = true;",
        },
    )
    (static_dir / "chunks" / "lazy.js").unlink()

    with pytest.raises(BundleArtifactError, match=r"missing: chunks/lazy\.js"):
        _widget_class_for_static_dir(static_dir)()


def test_bundle_supports_manifest_without_css(tmp_path: pathlib.Path) -> None:
    static_dir = tmp_path / "static"
    _write_bundle(static_dir, style=None)

    esm, css = Bundle(static_dir=static_dir).anywidget_assets()

    assert esm == static_dir / "index.js"
    assert css == ""


def test_bundle_reads_style_source(tmp_path: pathlib.Path) -> None:
    static_dir = tmp_path / "static"
    _write_bundle(static_dir, style="styles/theme.css")
    (static_dir / "styles" / "theme.css").write_text(
        ".widget { color: rebeccapurple; }",
        encoding="utf-8",
    )

    assert Bundle(static_dir=static_dir).read_style() == ".widget { color: rebeccapurple; }"


def test_bundle_reads_style_independently_of_application_modules(
    tmp_path: pathlib.Path,
) -> None:
    static_dir = tmp_path / "static"
    _write_bundle(
        static_dir,
        sources={
            "chunks/app.js": _APP_SOURCE,
            "chunks/lazy.js": "export const lazy = true;",
        },
    )
    (static_dir / "chunks" / "lazy.js").unlink()

    assert Bundle(static_dir=static_dir).read_style() == ".widget {}"


def test_bundled_widget_can_leave_css_to_another_model(
    tmp_path: pathlib.Path,
) -> None:
    static_dir = tmp_path / "static"
    _write_bundle(static_dir)
    owner = _widget_class_for_static_dir(static_dir)()
    css_consumer = _widget_class_for_static_dir(
        static_dir,
        include_bundle_css=False,
    )()

    owner_state = owner.get_state(["_esm", "_css"])
    consumer_state = css_consumer.get_state(["_esm", "_css"])

    assert consumer_state["_esm"] == owner_state["_esm"]
    assert owner_state["_css"] == ".widget {}"
    assert consumer_state["_css"] == ""


@pytest.mark.parametrize(
    ("dev_entry", "expected_path"),
    [
        ("/@anywidget-bundle/entry", "/@anywidget-bundle/entry?anywidget"),
        ("/@weather-widget/entry", "/@weather-widget/entry?anywidget"),
    ],
)
def test_bundle_uses_configured_dev_server_entry(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: pathlib.Path,
    dev_entry: str,
    expected_path: str,
) -> None:
    bundle = Bundle(
        static_dir=tmp_path,
        dev_server_env="WIDGET_VITE_SERVER",
        dev_entry=dev_entry,
    )
    monkeypatch.setenv("WIDGET_VITE_SERVER", "127.0.0.1:5173/")

    esm, css = bundle.anywidget_assets()

    assert esm == f"http://127.0.0.1:5173{expected_path}"
    assert css == ""
    assert bundle.read_style() == ""


def test_bundle_preserves_dev_server_base_path(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: pathlib.Path,
) -> None:
    bundle = Bundle(
        static_dir=tmp_path,
        dev_server_env="WIDGET_VITE_SERVER",
    )
    monkeypatch.setenv("WIDGET_VITE_SERVER", "https://example.test/docs/")

    esm, css = bundle.anywidget_assets()

    assert esm == "https://example.test/docs/@anywidget-bundle/entry?anywidget"
    assert css == ""


@pytest.mark.parametrize(
    "dev_entry",
    [
        "@weather-widget/entry",
        "//weather-widget/entry",
        "/",
        "/weather-widget/../entry",
        "/weather-widget\\entry",
        "/weather-widget/entry?mode=dev",
        "/weather-widget/entry#dev",
        "/weather-widget/%2e%2e/entry",
        "/weather widget/entry",
        "/wëather/entry",
    ],
)
def test_bundle_rejects_invalid_dev_entry(
    tmp_path: pathlib.Path,
    dev_entry: str,
) -> None:
    with pytest.raises(ValueError, match="dev_entry"):
        Bundle(static_dir=tmp_path, dev_entry=dev_entry)


def test_bundle_uses_custom_manifest_paths(tmp_path: pathlib.Path) -> None:
    static_dir = tmp_path / "static"
    app_source = "export default { render() { return 'weather'; } };"
    _write_bundle(
        static_dir,
        entry="esm/widget.mjs",
        app="modules/main.mjs",
        style="styles/widget.css",
        sources={
            "modules/main.mjs": app_source,
            "modules/lazy-D4E5F6.mjs": "export const forecast = true;",
        },
    )
    bundle = Bundle(static_dir=static_dir)

    esm, css = bundle.anywidget_assets()

    assert esm == static_dir / "esm/widget.mjs"
    assert css == static_dir / "styles/widget.css"
    assert bundle.read_module("modules/main.mjs") == app_source
    assert bundle.read_module("modules/lazy-D4E5F6.mjs") == "export const forecast = true;"


def test_bundle_resolves_static_dir_at_construction(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: pathlib.Path,
) -> None:
    project_dir = tmp_path / "project"
    static_dir = project_dir / "static"
    _write_bundle(static_dir)
    project_dir.mkdir(exist_ok=True)
    monkeypatch.chdir(project_dir)
    bundle = Bundle(static_dir="static")
    monkeypatch.chdir(tmp_path)

    esm, _css = bundle.anywidget_assets()

    assert esm == static_dir / "index.js"


def test_bundled_widget_sends_module_source_in_one_binary_buffer(
    tmp_path: pathlib.Path,
) -> None:
    static_dir = tmp_path / "static"
    source = "export default { render() {} };" + "x" * (5 * 1024 * 1024)
    _write_bundle(static_dir, sources={"chunks/app.js": source})
    widget = _widget_class_for_static_dir(static_dir)()
    state_before_request = widget.get_state()

    response, buffers = _request(widget)

    assert response == {
        "type": "anywidget-bundle:response",
        "version": 2,
        "id": "request-1",
        "path": "chunks/app.js",
    }
    assert buffers == [source.encode()]
    assert widget.get_state() == state_before_request


def test_bundled_widget_serves_custom_manifest_module(
    tmp_path: pathlib.Path,
) -> None:
    static_dir = tmp_path / "static"
    _write_bundle(
        static_dir,
        entry="esm/widget.mjs",
        app="modules/main.mjs",
        style=None,
        sources={
            "modules/main.mjs": _APP_SOURCE,
            "modules/lazy.mjs": "export const lazy = true;",
        },
    )
    widget = _widget_class_for_static_dir(static_dir)()

    response, buffers = _request(
        widget,
        "modules/lazy.mjs",
        request_id="load-lazy",
    )

    assert response == {
        "type": "anywidget-bundle:response",
        "version": 2,
        "id": "load-lazy",
        "path": "modules/lazy.mjs",
    }
    assert buffers == [b"export const lazy = true;"]


def test_bundled_widget_ignores_unrelated_custom_messages(
    tmp_path: pathlib.Path,
) -> None:
    static_dir = tmp_path / "static"
    _write_bundle(static_dir)
    widget = _widget_class_for_static_dir(static_dir)()

    widget._handle_custom_msg({"type": "another-message"}, [])

    assert widget.sent == []


def test_bundled_widget_answers_a_request_without_a_path(tmp_path: pathlib.Path) -> None:
    static_dir = tmp_path / "static"
    _write_bundle(static_dir)
    widget = _widget_class_for_static_dir(static_dir)()

    assert _request(widget, None) == (
        {
            "type": "anywidget-bundle:response",
            "version": 2,
            "id": "request-1",
            "path": None,
        },
        [],
    )


def test_a_rebuild_names_both_bundles_to_widgets_created_before_it(
    tmp_path: pathlib.Path,
) -> None:
    static_dir = tmp_path / "static"
    _write_bundle(
        static_dir,
        bundle_id="a" * 64,
        sources={"chunks/app.js": "export default 1;", "chunks/chunk-old.js": "export {};"},
    )
    widget = _widget_class_for_static_dir(static_dir)()
    (static_dir / "chunks" / "chunk-old.js").unlink()
    _write_bundle(
        static_dir,
        bundle_id="b" * 64,
        sources={"chunks/app.js": "export default 2;", "chunks/chunk-new.js": "export {};"},
    )

    replaced = {
        "code": "bundle_replaced",
        "message": (
            "This widget was created from bundle aaaaaaaaaaaa, and its files now hold bundle "
            "bbbbbbbbbbbb. Create the widget again to use the new build."
        ),
    }
    for module_path in ("chunks/app.js", "chunks/chunk-old.js"):
        response, buffers = _request(widget, module_path)
        assert response["error"] == replaced
        assert buffers == []


@pytest.mark.parametrize("manifest", [None, "{"])
def test_an_unfinished_rebuild_is_named_to_widgets_created_before_it(
    tmp_path: pathlib.Path,
    manifest: str | None,
) -> None:
    static_dir = tmp_path / "static"
    _write_bundle(static_dir)
    widget = _widget_class_for_static_dir(static_dir)()
    (static_dir / "chunks" / "app.js").unlink()
    if manifest is None:
        (static_dir / "anywidget.json").unlink()
    else:
        (static_dir / "anywidget.json").write_text(manifest, encoding="utf-8")

    response, _ = _request(widget)

    assert response["error"] == {
        "code": "bundle_replaced",
        "message": (
            "This widget was created from bundle aaaaaaaaaaaa, and its files are gone or being "
            "rebuilt. Create the widget again after the build completes."
        ),
    }


def test_a_widget_embeds_the_entry_that_matched_its_manifest(
    tmp_path: pathlib.Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    static_dir = tmp_path / "static"
    _write_bundle(static_dir)
    widget_class = _widget_class_for_static_dir(static_dir)
    entry = (static_dir / "index.js").resolve()
    original = entry.read_text(encoding="utf-8")
    read_text = pathlib.Path.read_text

    def read_then_rebuild(path: pathlib.Path, *args: Any, **kwargs: Any) -> str:
        text = read_text(path, *args, **kwargs)
        if path == entry:
            _write_bundle(static_dir, bundle_id="b" * 64)
        return text

    monkeypatch.setattr(pathlib.Path, "read_text", read_then_rebuild)
    widget = widget_class()
    # anywidget stores inline source as given.
    assert str(widget._esm) == original


def test_a_widget_created_after_a_rebuild_uses_the_new_build(tmp_path: pathlib.Path) -> None:
    static_dir = tmp_path / "static"
    _write_bundle(static_dir)
    widget_class = _widget_class_for_static_dir(static_dir)
    widget_class()
    _write_bundle(
        static_dir,
        bundle_id="b" * 64,
        sources={"chunks/app.js": "export default 2;", "chunks/chunk-new.js": "export {};"},
    )

    widget = widget_class()

    assert _request(widget, "chunks/app.js")[1] == [b"export default 2;"]
    assert _request(widget, "chunks/chunk-new.js")[1] == [b"export {};"]


def test_bundled_widget_refuses_a_module_that_differs_from_its_digest(
    tmp_path: pathlib.Path,
) -> None:
    static_dir = tmp_path / "static"
    _write_bundle(static_dir)
    widget = _widget_class_for_static_dir(static_dir)()
    (static_dir / "chunks" / "app.js").write_text("export default {};", encoding="utf-8")

    response, buffers = _request(widget)

    assert response["error"]["code"] == "digest_mismatch"
    assert buffers == []


def test_validation_rejects_a_module_that_differs_from_its_digest(
    tmp_path: pathlib.Path,
) -> None:
    static_dir = tmp_path / "static"
    _write_bundle(static_dir)
    (static_dir / "chunks" / "app.js").write_text("export default {};", encoding="utf-8")

    with pytest.raises(BundleArtifactError, match=r"chunks/app\.js.*digest"):
        Bundle(static_dir).validate()


def test_bundle_rejects_an_entry_from_another_build(tmp_path: pathlib.Path) -> None:
    static_dir = tmp_path / "static"
    _write_bundle(static_dir)
    (static_dir / "index.js").write_text(f'const id = "{"b" * 64}";', encoding="utf-8")

    with pytest.raises(BundleArtifactError, match="belongs to another build"):
        Bundle(static_dir).anywidget_assets()


def _write_released_0_1_bundle(static_dir: pathlib.Path, **changes: object) -> None:
    """Write a bundle as the npm releases 0.1.0 and 0.1.1 did."""
    chunks = static_dir / "chunks"
    chunks.mkdir(parents=True)
    (static_dir / "index.js").write_text("export default { render() {} };", encoding="utf-8")
    (static_dir / "widget.css").write_text(".widget {}", encoding="utf-8")
    (chunks / "app.js").write_text(_APP_SOURCE, encoding="utf-8")
    (chunks / "chunk-B1.js").write_text("export const value = 1;", encoding="utf-8")
    manifest = {
        "version": 1,
        "entry": "index.js",
        "style": "widget.css",
        "app": "chunks/app.js",
        "modules": ["chunks/app.js", "chunks/chunk-B1.js"],
    }
    (static_dir / "anywidget.json").write_text(json.dumps(manifest | changes), encoding="utf-8")


def test_a_widget_published_with_a_0_1_bundle_keeps_working(tmp_path: pathlib.Path) -> None:
    static_dir = tmp_path / "static"
    _write_released_0_1_bundle(static_dir)
    widget = _widget_class_for_static_dir(static_dir)()

    assert widget.get_state(["_esm", "_css"]) == {
        "_esm": "export default { render() {} };",
        "_css": ".widget {}",
    }
    assert _request(widget, "chunks/chunk-B1.js", version=1) == (
        {
            "type": "anywidget-bundle:response",
            "version": 1,
            "id": "request-1",
            "path": "chunks/chunk-B1.js",
        },
        [b"export const value = 1;"],
    )
    response, buffers = _request(widget, "index.js", version=1)
    assert (response["version"], response["error"]["code"]) == (1, "invalid_path")
    assert buffers == []
    Bundle(static_dir).validate()


@pytest.mark.parametrize(
    "modules",
    [{"chunks/app.js": _DIGEST}, ["chunks/app.js", "chunks/app.js"], ["../app.js"], [], None],
)
def test_a_0_1_manifest_still_needs_a_valid_module_list(
    tmp_path: pathlib.Path, modules: object
) -> None:
    static_dir = tmp_path / "static"
    _write_released_0_1_bundle(static_dir, modules=modules)

    with pytest.raises(BundleArtifactError, match="manifest modules"):
        Bundle(static_dir).anywidget_assets()


@pytest.mark.parametrize(
    ("request_id", "module_path", "version", "code"),
    [
        ("request-1", "chunks/app.js", 3, "unsupported_version"),
        ("request-1", "chunks/app.js", True, "unsupported_version"),
        ("request-1", "chunks/app.js", 2.0, "unsupported_version"),
        (None, "chunks/app.js", 2, "invalid_request"),
        ("request-1", 7, 2, "invalid_request"),
    ],
)
def test_bundled_widget_reports_malformed_requests(
    tmp_path: pathlib.Path,
    request_id: object,
    module_path: object,
    version: object,
    code: str,
) -> None:
    static_dir = tmp_path / "static"
    _write_bundle(static_dir)
    widget = _widget_class_for_static_dir(static_dir)()

    response, buffers = _request(
        widget,
        module_path,
        request_id=request_id,
        version=version,
    )

    assert response["error"]["code"] == code
    assert buffers == []


@pytest.mark.parametrize(
    "module_path",
    [
        "index.js",
        "/chunks/app.js",
        "chunks/../index.js",
        "chunks/app.css",
        "chunks\\app.js",
        "chunks/missing.js",
    ],
)
def test_bundled_widget_rejects_modules_outside_the_manifest(
    tmp_path: pathlib.Path,
    module_path: str,
) -> None:
    static_dir = tmp_path / "static"
    _write_bundle(static_dir)
    widget = _widget_class_for_static_dir(static_dir)()

    response, buffers = _request(widget, module_path)

    assert response["error"] == {
        "code": "invalid_path",
        "message": "Requested module is not part of this bundle.",
    }
    assert buffers == []


def test_bundled_widget_reports_missing_manifest_module_with_sanitized_error(
    tmp_path: pathlib.Path,
) -> None:
    static_dir = tmp_path / "static"
    _write_bundle(static_dir)
    widget = _widget_class_for_static_dir(static_dir)()
    (static_dir / "chunks" / "app.js").unlink()

    response, buffers = _request(widget)

    assert response["error"] == {
        "code": "not_found",
        "message": "Requested bundle module was not found.",
    }
    assert buffers == []


def test_bundled_widget_sanitizes_module_read_errors(
    tmp_path: pathlib.Path,
) -> None:
    static_dir = tmp_path / "static"
    _write_bundle(static_dir)
    widget = _widget_class_for_static_dir(static_dir)()
    module = static_dir / "chunks" / "app.js"
    module.unlink()
    module.mkdir()

    response, buffers = _request(widget)

    assert response["error"] == {
        "code": "read_failed",
        "message": "Requested bundle module could not be read.",
    }
    assert buffers == []


def test_bundled_widget_rejects_symlink_escape(
    tmp_path: pathlib.Path,
) -> None:
    static_dir = tmp_path / "static"
    _write_bundle(static_dir, sources={})
    outside = tmp_path / "outside.js"
    outside.write_text(_APP_SOURCE, encoding="utf-8")
    module = static_dir / "chunks" / "app.js"
    module.parent.mkdir(parents=True)
    try:
        module.symlink_to(outside)
    except (OSError, NotImplementedError) as error:
        pytest.skip(f"symlinks are unavailable: {error}")
    manifest = json.loads((static_dir / "anywidget.json").read_text())
    manifest["modules"] = {"chunks/app.js": _DIGEST}
    (static_dir / "anywidget.json").write_text(json.dumps(manifest))
    with pytest.raises(BundleArtifactError, match="escapes its static directory"):
        _widget_class_for_static_dir(static_dir)()


def test_bundled_widget_rejects_symlinked_module_directory_escape(
    tmp_path: pathlib.Path,
) -> None:
    static_dir = tmp_path / "static"
    _write_bundle(static_dir, app="modules/main.mjs", sources={})
    outside_dir = tmp_path / "outside"
    outside_dir.mkdir()
    (outside_dir / "main.mjs").write_text(_APP_SOURCE, encoding="utf-8")
    try:
        (static_dir / "modules").symlink_to(outside_dir, target_is_directory=True)
    except (OSError, NotImplementedError) as error:
        pytest.skip(f"symlinks are unavailable: {error}")
    manifest = json.loads((static_dir / "anywidget.json").read_text())
    manifest["modules"] = {"modules/main.mjs": _DIGEST}
    (static_dir / "anywidget.json").write_text(json.dumps(manifest))
    with pytest.raises(BundleArtifactError, match="escapes its static directory"):
        _widget_class_for_static_dir(static_dir)()


@pytest.mark.parametrize(
    "manifest",
    [
        [],
        {"version": 1},
        {
            "version": 2,
            "entry": "index.js",
            "style": None,
            "app": "chunks/app.js",
            "modules": {"chunks/app.js": _DIGEST},
        },
        {
            "version": 2,
            "id": _BUNDLE_ID,
            "entry": "index.js",
            "app": "chunks/app.js",
            "modules": {"chunks/app.js": _DIGEST},
        },
        {
            "version": 2,
            "id": _BUNDLE_ID,
            "entry": "../widget.js",
            "style": "widget.css",
            "app": "chunks/app.js",
            "modules": {"chunks/app.js": _DIGEST},
        },
        {
            "version": 2,
            "id": _BUNDLE_ID,
            "entry": "widget.css",
            "style": "widget.css",
            "app": "chunks/app.js",
            "modules": {"chunks/app.js": _DIGEST},
        },
        {
            "version": 2,
            "id": _BUNDLE_ID,
            "entry": ".js",
            "style": None,
            "app": "chunks/app.js",
            "modules": {"chunks/app.js": _DIGEST},
        },
        {
            "version": 2,
            "id": _BUNDLE_ID,
            "entry": "index.js",
            "style": "../styles/widget.css",
            "app": "chunks/app.js",
            "modules": {"chunks/app.js": _DIGEST},
        },
        {
            "version": 2,
            "id": _BUNDLE_ID,
            "entry": "index.js",
            "style": "styles/widget.js",
            "app": "chunks/app.js",
            "modules": {"chunks/app.js": _DIGEST},
        },
        {
            "version": 2,
            "id": _BUNDLE_ID,
            "entry": "index.js",
            "style": "styles/.css",
            "app": "chunks/app.js",
            "modules": {"chunks/app.js": _DIGEST},
        },
        {
            "version": 2,
            "id": _BUNDLE_ID,
            "entry": "index.js",
            "style": None,
            "app": "/chunks/app.js",
            "modules": {"chunks/app.js": _DIGEST},
        },
        {
            "version": 2,
            "id": _BUNDLE_ID,
            "entry": "index.js",
            "style": None,
            "app": "chunks/app.css",
            "modules": {"chunks/app.css": _DIGEST},
        },
        {
            "version": 2,
            "id": _BUNDLE_ID,
            "entry": "index.js",
            "style": None,
            "app": "chunks/.mjs",
            "modules": {"chunks/.mjs": _DIGEST},
        },
        {
            "version": 2,
            "id": _BUNDLE_ID,
            "entry": "index.js",
            "style": None,
            "app": "chunks/app.js",
            "modules": "chunks/app.js",
        },
        {
            "version": 2,
            "id": _BUNDLE_ID,
            "entry": "index.js",
            "style": None,
            "app": "chunks/app.js",
            "modules": {"chunks/../app.js": _DIGEST},
        },
        {
            "version": 2,
            "id": _BUNDLE_ID,
            "entry": "index.js",
            "style": None,
            "app": "chunks/app.js",
            "modules": {"chunks/app.js": "0f3a"},
        },
        {
            "version": 2,
            "id": _BUNDLE_ID,
            "entry": "index.js",
            "style": None,
            "app": "chunks/app.js",
            "modules": {"chunks/lazy.js": _DIGEST},
        },
        {
            "version": 2,
            "id": _BUNDLE_ID,
            "entry": "index.js",
            "style": None,
            "app": "chunks/app.js",
            "modules": {"chunks/app.js": _DIGEST, "index.js": _DIGEST},
        },
        {
            "version": 2,
            "id": _BUNDLE_ID,
            "entry": "index.js",
            "style": None,
            "app": "chunks/[name].js",
            "modules": {"chunks/[name].js": _DIGEST},
        },
        {
            "version": 2,
            "id": _BUNDLE_ID,
            "entry": "index.js",
            "style": None,
            "app": "modules/CON.js",
            "modules": {"modules/CON.js": _DIGEST},
        },
        {
            "version": 2,
            "id": _BUNDLE_ID,
            "entry": "index.js",
            "style": None,
            "app": "chunks/app.js",
            "modules": {"chunks/app.js": _DIGEST, "chunks/APP.js": _DIGEST},
        },
        {
            "version": 2,
            "id": _BUNDLE_ID,
            "entry": "index.js",
            "style": None,
            "app": "modules/main.js",
            "modules": {"modules/main.js": _DIGEST, "modules/main.js/lazy.js": _DIGEST},
        },
        {
            "version": 2,
            "id": _BUNDLE_ID,
            "entry": "index.js",
            "style": "chunks/app.js/widget.css",
            "app": "chunks/app.js",
            "modules": {"chunks/app.js": _DIGEST},
        },
    ],
    ids=[
        "not-an-object",
        "unsupported-version",
        "missing-id",
        "missing-style",
        "entry-traversal",
        "entry-suffix",
        "entry-extension-only",
        "style-traversal",
        "style-suffix",
        "style-extension-only",
        "app-absolute",
        "app-suffix",
        "app-extension-only",
        "modules-not-an-object",
        "module-traversal",
        "module-without-digest",
        "app-missing-from-modules",
        "entry-in-modules",
        "template-token",
        "reserved-filename",
        "case-folded-module-collision",
        "ancestor-module-collision",
        "style-module-ancestor-collision",
    ],
)
def test_bundle_rejects_malformed_manifest(
    tmp_path: pathlib.Path,
    manifest: object,
) -> None:
    static_dir = tmp_path / "static"
    static_dir.mkdir()
    (static_dir / "anywidget.json").write_text(json.dumps(manifest))

    with pytest.raises(BundleArtifactError, match="anywidget bundle manifest"):
        Bundle(static_dir).anywidget_assets()


@pytest.mark.parametrize(
    "path",
    [
        "café.js",
        "emoji-😀.js",
        "space name.js",
        "dollar$.js",
        "\ud800.js",
    ],
)
def test_bundle_rejects_artifact_paths_outside_the_portable_ascii_grammar(
    tmp_path: pathlib.Path,
    path: str,
) -> None:
    static_dir = tmp_path / "static"
    static_dir.mkdir()
    manifest = {
        "version": 2,
        "id": _BUNDLE_ID,
        "entry": "index.js",
        "style": None,
        "app": path,
        "modules": {path: _DIGEST},
    }
    (static_dir / "anywidget.json").write_text(json.dumps(manifest))

    with pytest.raises(BundleArtifactError, match="manifest app"):
        Bundle(static_dir).anywidget_assets()


def test_bundle_reports_missing_manifest(
    tmp_path: pathlib.Path,
) -> None:
    static_dir = tmp_path / "static"
    static_dir.mkdir()

    with pytest.raises(BundleArtifactError, match="manifest is missing"):
        Bundle(static_dir).anywidget_assets()


def test_bundle_reports_invalid_json_manifest(
    tmp_path: pathlib.Path,
) -> None:
    static_dir = tmp_path / "static"
    static_dir.mkdir()

    (static_dir / "anywidget.json").write_text("{")
    with pytest.raises(BundleArtifactError, match="manifest is not valid JSON"):
        Bundle(static_dir).anywidget_assets()


@pytest.mark.parametrize(
    "value",
    [
        "file:///tmp/widget",
        "http://",
        "http://example.test:invalid",
        "https://example.test/vite?",
        "https://example.test/vite#",
    ],
)
def test_bundle_rejects_invalid_dev_server(
    tmp_path: pathlib.Path,
    monkeypatch: pytest.MonkeyPatch,
    value: str,
) -> None:
    monkeypatch.setenv("WIDGET_VITE_SERVER", value)
    bundle = Bundle(tmp_path, dev_server_env="WIDGET_VITE_SERVER")

    with pytest.raises(ValueError, match=r"HTTP server URL|query or fragment"):
        bundle.anywidget_assets()


def test_bundle_rejects_entry_symlink_escape(tmp_path: pathlib.Path) -> None:
    static_dir = tmp_path / "static"
    _write_bundle(static_dir)
    outside = tmp_path / "outside.js"
    outside.write_text(_APP_SOURCE, encoding="utf-8")
    entry = static_dir / "index.js"
    entry.unlink()
    try:
        entry.symlink_to(outside)
    except (OSError, NotImplementedError) as error:
        pytest.skip(f"symlinks are unavailable: {error}")

    with pytest.raises(BundleArtifactError, match="escapes its static directory"):
        Bundle(static_dir).anywidget_assets()


def test_bundled_widget_reports_invalid_entry_utf8(tmp_path: pathlib.Path) -> None:
    static_dir = tmp_path / "static"
    _write_bundle(static_dir)
    (static_dir / "index.js").write_bytes(b"\xff")

    class Widget(BundledWidget):
        bundle = Bundle(static_dir)

    with pytest.raises(BundleArtifactError, match="could not be read"):
        Widget()


def test_bundled_widget_publishes_browser_lifecycle_status(tmp_path: pathlib.Path) -> None:
    _write_bundle(tmp_path)
    widget = _widget_class_for_static_dir(tmp_path)()
    changes: list[dict[str, Any]] = []
    widget.observe(lambda change: changes.append(change["new"]), names="bundle_status")
    error = {
        "phase": "load",
        "name": "SyntaxError",
        "message": "invalid module",
        "stack": "source:1",
    }
    for state in ("loading", "error", "ready", "disposed"):
        widget._handle_custom_msg(
            {
                "type": "anywidget-bundle:status",
                "version": 1,
                "state": state,
                **({"error": error} if state == "error" else {}),
            },
            [],
        )
    assert [change["state"] for change in changes] == ["loading", "error", "ready", "disposed"]
    assert changes[1]["error"] == error
    assert widget.sent == []
    widget.close()


@pytest.mark.parametrize(
    "updates",
    [
        {"version": True},
        {"state": "unknown"},
        {"state": "error"},
        {"state": "error", "error": {"phase": "load", "name": "Error", "message": 42, "stack": ""}},
    ],
)
def test_bundled_widget_ignores_invalid_status(
    tmp_path: pathlib.Path, updates: dict[str, Any]
) -> None:
    _write_bundle(tmp_path)
    widget = _widget_class_for_static_dir(tmp_path)()
    widget._handle_custom_msg(
        {"type": "anywidget-bundle:status", "version": 1, "state": "ready", **updates}, []
    )
    assert widget.bundle_status == {"state": "idle"}
    widget.close()
