"""Load Vite-built anywidget assets and serve their JavaScript modules."""

from __future__ import annotations

import dataclasses
import functools
import hashlib
import json
import os
import pathlib
import re
import stat
from collections.abc import Mapping, Sequence
from typing import Any, ClassVar, TypeGuard
from urllib.parse import urlsplit

import anywidget
import traitlets

_DEFAULT_DEV_ENTRY = "/@anywidget-bundle/entry"
_MANIFEST_FILE = "anywidget.json"
# A published widget keeps the manifest and the bootstrap of the npm release that
# built it, while installers pick this package separately. Read every released
# manifest version, and answer the message protocol of the same number.
_FORMAT_VERSIONS = (1, 2)
_FORMAT_VERSION = _FORMAT_VERSIONS[-1]
_STATUS_VERSION = 1
_REQUEST_TYPE = "anywidget-bundle:request"
_RESPONSE_TYPE = "anywidget-bundle:response"
_JAVASCRIPT_EXTENSIONS = frozenset({".js", ".mjs"})
_STYLE_EXTENSIONS = frozenset({".css"})
_SHA256 = re.compile(r"[0-9a-f]{64}")
_PORTABLE_PATH_SEGMENT = re.compile(r"[A-Za-z0-9._-]+")
_DEV_PATH_SEGMENT = re.compile(r"[A-Za-z0-9._@-]+")
_RESERVED_FILENAMES = frozenset(
    {"con", "prn", "aux", "nul"}
    | {f"com{index}" for index in range(1, 10)}
    | {f"lpt{index}" for index in range(1, 10)}
)


class BundleArtifactError(RuntimeError):
    """Raised when a built bundle is missing or has an invalid manifest."""


class BundleModuleError(RuntimeError):
    """Raised when a requested JavaScript module cannot be served."""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code


@dataclasses.dataclass(frozen=True)
class _BundleManifest:
    # Version 1 has no id and no digests.
    id: str | None
    entry: str
    style: str | None
    app: str
    # Maps each path Python may serve to the digest of its source.
    modules: Mapping[str, str | None]


@dataclasses.dataclass(frozen=True, init=False)
class Bundle:
    """Resolve assets from an ``anywidget.json`` manifest.

    ``static_dir`` is resolved when the bundle is created, so later working
    directory changes do not affect artifact lookup. ``dev_server_env`` names
    the environment variable that selects a Vite server base URL. ``dev_entry``
    is the server path for the development module. The loader appends the
    anywidget query parameter when it builds the development URL.
    """

    static_dir: pathlib.Path
    dev_server_env: str | None
    dev_entry: str

    def __init__(
        self,
        static_dir: str | pathlib.Path,
        dev_server_env: str | None = None,
        dev_entry: str = _DEFAULT_DEV_ENTRY,
    ) -> None:
        object.__setattr__(
            self,
            "static_dir",
            pathlib.Path(static_dir).expanduser().resolve(),
        )
        object.__setattr__(self, "dev_server_env", dev_server_env)
        object.__setattr__(self, "dev_entry", _validate_dev_entry(dev_entry))

    def anywidget_assets(self) -> tuple[str | pathlib.Path, str | pathlib.Path]:
        """Return the anywidget ESM and CSS assets for this bundle."""

        esm, css, manifest = self._resolve_assets()
        return esm if manifest is None else self._artifact_path(manifest.entry), css

    def _resolve_assets(self) -> tuple[str, str | pathlib.Path, _BundleManifest | None]:
        """Return the entry URL or source, the stylesheet, and the production manifest."""

        dev_server = self._dev_server()
        if dev_server is not None:
            # Vite owns the app graph and imported styles during development.
            return f"{dev_server}{self.dev_entry}?anywidget", "", None

        manifest = self._read_manifest()
        entry = self._check_artifacts(manifest)
        style = self._artifact_path(manifest.style) if manifest.style is not None else ""
        return entry, style, manifest

    def validate(self) -> None:
        """Validate that the artifacts on disk are the ones the manifest describes."""

        manifest = self._read_manifest()
        self._check_artifacts(manifest)
        for module_path in manifest.modules:
            try:
                self._read_module(manifest, module_path)
            except BundleModuleError as error:
                raise BundleArtifactError(
                    f"anywidget bundle artifact is invalid: {module_path}. {error}"
                ) from error

    def _check_artifacts(self, manifest: _BundleManifest) -> str:
        """Check the files that the manifest names and return the entry source."""

        # Check the complete graph before a model can request any of its modules.
        artifact_paths = [manifest.entry, *manifest.modules]
        if manifest.style is not None:
            artifact_paths.append(manifest.style)

        for relative_path in artifact_paths:
            artifact = self._artifact_path(relative_path)
            try:
                mode = artifact.stat().st_mode
            except FileNotFoundError as error:
                raise BundleArtifactError(
                    f"anywidget bundle artifact is missing: {relative_path}"
                ) from error
            except OSError as error:
                raise BundleArtifactError(
                    f"anywidget bundle artifact could not be inspected: {relative_path}"
                ) from error
            if not stat.S_ISREG(mode):
                raise BundleArtifactError(
                    f"anywidget bundle artifact must be a regular file: {relative_path}"
                )

        # The bootstrap names the page-wide graph by this id. An entry from
        # another build would load these modules under the wrong identity.
        # Callers use the source checked here, since a rebuild can replace the file.
        entry = _asset_text(self._artifact_path(manifest.entry))
        if manifest.id is not None and manifest.id not in entry:
            raise BundleArtifactError(
                f"anywidget bundle entry {manifest.entry} belongs to another build than "
                f"{_MANIFEST_FILE}. Build the frontend again."
            )
        return entry

    def read_style(self) -> str:
        """Return stylesheet source, or an empty string in CSS-free and development modes."""

        if self._dev_server() is not None:
            return ""
        style = self._read_manifest().style
        if style is None:
            return ""
        return _asset_text(self._artifact_path(style))

    def read_module(self, module_path: object) -> str:
        """Read an exact JavaScript module listed by the bundle manifest."""

        try:
            return self._read_module(self._read_manifest(), module_path).decode("utf-8")
        except UnicodeError as error:
            raise BundleModuleError(
                "read_failed",
                "Requested bundle module could not be read.",
            ) from error

    def _read_module(self, manifest: _BundleManifest, module_path: object) -> bytes:
        """Read a module and verify that it is the one the manifest describes."""

        if not isinstance(module_path, str) or module_path not in manifest.modules:
            raise BundleModuleError(
                "invalid_path",
                "Requested module is not part of this bundle.",
            )

        try:
            source = self._artifact_path(module_path).read_bytes()
        except BundleArtifactError as error:
            raise BundleModuleError(
                "invalid_path",
                "Requested module is not part of this bundle.",
            ) from error
        except FileNotFoundError as error:
            self._raise_if_replaced(manifest)
            raise BundleModuleError(
                "not_found",
                "Requested bundle module was not found.",
            ) from error
        except OSError as error:
            raise BundleModuleError(
                "read_failed",
                "Requested bundle module could not be read.",
            ) from error

        # The page shares this source between models by bundle id, so a file from
        # another build must never be served under it.
        digest = manifest.modules[module_path]
        if digest is not None and hashlib.sha256(source).hexdigest() != digest:
            self._raise_if_replaced(manifest)
            raise BundleModuleError(
                "digest_mismatch",
                f"Requested bundle module does not match its digest in {_MANIFEST_FILE}.",
            )
        return source

    def _raise_if_replaced(self, manifest: _BundleManifest) -> None:
        if manifest.id is None:
            return
        try:
            current = self._read_manifest()
        except BundleArtifactError as error:
            raise BundleModuleError(
                "bundle_replaced",
                f"This widget was created from bundle {manifest.id[:12]}, and its files are gone "
                "or being rebuilt. Create the widget again after the build completes.",
            ) from error
        if current.id != manifest.id:
            replacement = f"bundle {current.id[:12]}" if current.id else "an older bundle"
            raise BundleModuleError(
                "bundle_replaced",
                f"This widget was created from bundle {manifest.id[:12]}, and its files now "
                f"hold {replacement}. Create the widget again to use the new build.",
            )

    def _read_manifest(self) -> _BundleManifest:
        """Parse the manifest that is on disk now."""

        manifest_path = self._artifact_path(_MANIFEST_FILE)
        try:
            return _load_manifest(manifest_path.read_text(encoding="utf-8"))
        except FileNotFoundError as error:
            raise BundleArtifactError("anywidget bundle manifest is missing") from error
        except json.JSONDecodeError as error:
            raise BundleArtifactError("anywidget bundle manifest is not valid JSON") from error
        except (OSError, UnicodeError) as error:
            raise BundleArtifactError("anywidget bundle manifest could not be read") from error

    def _artifact_path(self, relative_path: str) -> pathlib.Path:
        candidate = self.static_dir.joinpath(*pathlib.PurePosixPath(relative_path).parts)
        try:
            # Resolve symlinks before containment so each artifact target stays
            # inside static_dir.
            resolved = candidate.resolve()
        except (OSError, RuntimeError) as error:
            raise BundleArtifactError("anywidget bundle artifact could not be resolved") from error
        try:
            resolved.relative_to(self.static_dir)
        except ValueError as error:
            raise BundleArtifactError(
                "anywidget bundle artifact escapes its static directory"
            ) from error
        return resolved

    def _dev_server(self) -> str | None:
        if self.dev_server_env is None:
            return None
        value = os.environ.get(self.dev_server_env, "").strip()
        if not value:
            return None
        if "://" not in value:
            value = f"http://{value}"
        try:
            parsed = urlsplit(value)
            port = parsed.port
        except ValueError as error:
            raise ValueError(f"{self.dev_server_env} must contain an HTTP server URL") from error
        if (
            parsed.scheme not in {"http", "https"}
            or parsed.hostname is None
            or (port is not None and not 0 < port < 65536)
        ):
            raise ValueError(f"{self.dev_server_env} must contain an HTTP server URL")
        if "?" in value or "#" in value:
            raise ValueError(f"{self.dev_server_env} must not contain a query or fragment")
        return value.rstrip("/")


class BundledWidget(anywidget.AnyWidget):
    """anywidget model that serves bundle modules over custom messages."""

    bundle: ClassVar[Bundle]
    include_bundle_css: ClassVar[bool] = True
    bundle_status = traitlets.Dict(default_value={"state": "idle"}, read_only=True)

    def __init__(self, *args: Any, **kwargs: Any) -> None:
        # AnyWidget snapshots instance-level _esm and _css when it creates their
        # synchronized traits, so materialize file paths before its initializer.
        # A rebuild can replace the files while the kernel runs, so keep the
        # manifest that belongs to this widget's bootstrap.
        self._esm, css, self._bundle_manifest = self.bundle._resolve_assets()
        self._css = _asset_text(css) if self.include_bundle_css else ""
        super().__init__(*args, **kwargs)
        self.on_msg(self._handle_bundle_message)

    def _handle_bundle_message(
        self,
        _widget: object,
        content: object,
        _buffers: Sequence[memoryview],
    ) -> None:
        # Custom messages share the widget comm. Leave envelopes owned by other
        # features untouched.
        if not isinstance(content, Mapping):
            return
        if content.get("type") == "anywidget-bundle:status":
            if not _is_version(content.get("version"), _STATUS_VERSION):
                return
            state = content.get("state")
            if state not in ("loading", "ready", "error", "disposed"):
                return
            status: dict[str, Any] = {"state": state}
            if state == "error":
                error = content.get("error")
                if not isinstance(error, Mapping) or error.get("phase") not in (
                    "load",
                    "initialize",
                    "render",
                ):
                    return
                if not all(isinstance(error.get(key), str) for key in ("name", "message", "stack")):
                    return
                status["error"] = {
                    key: error.get(key) for key in ("phase", "name", "message", "stack")
                }
            self.set_trait("bundle_status", status)
            return
        if content.get("type") != _REQUEST_TYPE:
            return

        request_id = content.get("id")
        module_path = content.get("path")
        version = content.get("version")
        supported = _is_version(version, *_FORMAT_VERSIONS)
        # Imports can resolve out of order, so every response carries enough
        # request identity for the browser to settle the matching promise.
        response: dict[str, Any] = {
            "type": _RESPONSE_TYPE,
            "version": version if supported else _FORMAT_VERSION,
            "id": request_id if isinstance(request_id, str) else "",
            "path": module_path if isinstance(module_path, str) else None,
        }

        if not supported:
            response["error"] = {
                "code": "unsupported_version",
                "message": f"Bundle module protocol version must be one of {_FORMAT_VERSIONS}.",
            }
            self.send(response)
            return
        if (
            not isinstance(request_id, str)
            or not request_id
            or not (module_path is None or isinstance(module_path, str))
        ):
            response["error"] = {
                "code": "invalid_request",
                "message": "Bundle module request requires a string id and a string or null path.",
            }
            self.send(response)
            return
        if module_path is None:
            # The browser asks whether this kernel still answers.
            self.send(response)
            return

        try:
            if self._bundle_manifest is None:
                raise BundleModuleError(
                    "invalid_path",
                    "Requested module is not part of this bundle.",
                )
            source = self.bundle._read_module(self._bundle_manifest, module_path)
        except BundleModuleError as error:
            response["error"] = {"code": error.code, "message": str(error)}
            self.send(response)
            return
        # Keep source outside synchronized state and JSON by sending one binary
        # comm buffer.
        self.send(response, buffers=[source])


# Widgets of one build share the parsed manifest.
@functools.lru_cache(maxsize=8)
def _load_manifest(text: str) -> _BundleManifest:
    return _parse_manifest(json.loads(text))


def _parse_manifest(raw: object) -> _BundleManifest:
    if not isinstance(raw, Mapping):
        raise BundleArtifactError("anywidget bundle manifest must be an object")
    if not _is_version(raw.get("version"), *_FORMAT_VERSIONS):
        raise BundleArtifactError(
            f"anywidget bundle manifest version must be one of {_FORMAT_VERSIONS}. Upgrade the "
            "Python package anywidget-bundle to read this bundle."
        )
    digests = raw.get("version") != 1
    bundle_id = raw.get("id") if digests else None
    if digests and not _is_sha256(bundle_id):
        raise BundleArtifactError("anywidget bundle manifest id must be a SHA-256 digest")
    entry = raw.get("entry")
    if not isinstance(entry, str) or not _is_javascript_path(entry):
        raise BundleArtifactError(
            "anywidget bundle manifest entry must be a relative JavaScript path"
        )

    if "style" not in raw:
        raise BundleArtifactError(
            "anywidget bundle manifest style must be a relative CSS path or null"
        )
    style = raw.get("style")
    if style is None:
        manifest_style = None
    elif isinstance(style, str) and _is_artifact_path(style, _STYLE_EXTENSIONS):
        manifest_style = style
    else:
        raise BundleArtifactError(
            "anywidget bundle manifest style must be a relative CSS path or null"
        )

    app = raw.get("app")
    if not isinstance(app, str) or not _is_javascript_path(app):
        raise BundleArtifactError(
            "anywidget bundle manifest app must be a relative JavaScript path"
        )

    modules = _parse_digests(raw.get("modules")) if digests else _parse_paths(raw.get("modules"))
    # anywidget evaluates entry directly. The runtime requests app and split
    # chunks through modules, which is the transport allowlist.
    if app not in modules or entry in modules:
        raise BundleArtifactError(
            "anywidget bundle manifest modules must include app and exclude entry"
        )
    artifact_paths = [_MANIFEST_FILE, entry, *modules]
    if manifest_style is not None:
        artifact_paths.append(manifest_style)
    if _artifact_paths_conflict(artifact_paths):
        raise BundleArtifactError("anywidget bundle manifest artifact paths must not collide")
    return _BundleManifest(
        id=bundle_id,
        entry=entry,
        style=manifest_style,
        app=app,
        modules=modules,
    )


def _parse_digests(modules: object) -> Mapping[str, str]:
    if not isinstance(modules, Mapping) or not all(
        _is_javascript_path(path) and _is_sha256(digest) for path, digest in modules.items()
    ):
        raise BundleArtifactError(
            "anywidget bundle manifest modules must map JavaScript paths to SHA-256 digests"
        )
    return modules


def _parse_paths(modules: object) -> Mapping[str, None]:
    if (
        not isinstance(modules, list)
        or not all(isinstance(path, str) and _is_javascript_path(path) for path in modules)
        or len(modules) != len(set(modules))
    ):
        raise BundleArtifactError(
            "anywidget bundle manifest modules must be unique JavaScript paths"
        )
    return dict.fromkeys(modules)


def _is_version(value: object, *expected: int) -> bool:
    # bool compares equal to 1, so check the exact integer type.
    return type(value) is int and value in expected


def _is_sha256(value: object) -> TypeGuard[str]:
    return isinstance(value, str) and _SHA256.fullmatch(value) is not None


def _is_javascript_path(value: str) -> bool:
    return _is_artifact_path(value, _JAVASCRIPT_EXTENSIONS)


def _is_artifact_path(value: str, extensions: frozenset[str]) -> bool:
    if not _is_safe_relative_path(value):
        return False
    name = value.rsplit("/", 1)[-1]
    return any(len(name) > len(extension) and name.endswith(extension) for extension in extensions)


def _is_safe_relative_path(value: str) -> bool:
    # Artifact names cross JavaScript, wheel archives, and filesystems. An ASCII
    # grammar keeps validation identical across runtimes and Unicode versions.
    parts = value.split("/")
    return (
        bool(value)
        and all(part not in ("", ".", "..") for part in parts)
        and all(_PORTABLE_PATH_SEGMENT.fullmatch(part) is not None for part in parts)
        and all(not part.endswith(".") for part in parts)
        and all(part.split(".", 1)[0].lower() not in _RESERVED_FILENAMES for part in parts)
    )


def _artifact_paths_conflict(paths: Sequence[str]) -> bool:
    # The ASCII path grammar makes lowercase a stable cross-runtime key. Catch
    # case aliases and file-directory overlaps before a filesystem merges them.
    normalized = [path.lower() for path in paths]
    return any(
        path == other or path.startswith(f"{other}/")
        for index, path in enumerate(normalized)
        for other_index, other in enumerate(normalized)
        if index != other_index
    )


def _validate_dev_entry(value: object) -> str:
    if not isinstance(value, str):
        raise ValueError("dev_entry must be an absolute URL path")

    parts = value[1:].split("/")
    if (
        not value.startswith("/")
        or value.startswith("//")
        or "%" in value
        or any(part in ("", ".", "..") for part in parts)
        or any(_DEV_PATH_SEGMENT.fullmatch(part) is None for part in parts)
    ):
        raise ValueError("dev_entry must be an absolute URL path without query or fragment")
    return value


def _asset_text(asset: str | pathlib.Path) -> str:
    if not isinstance(asset, pathlib.Path):
        return asset
    try:
        return asset.read_text(encoding="utf-8")
    except FileNotFoundError as error:
        raise BundleArtifactError("anywidget bundle asset is missing") from error
    except (OSError, UnicodeError) as error:
        raise BundleArtifactError("anywidget bundle asset could not be read") from error
