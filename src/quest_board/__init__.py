"""Render quest-board-snapshot/1 documents as a board page."""


def _bundled_npm_version():
    """Version from the sibling package.json in the npm tarball.

    The npm package bundles this source tree next to its manifest, so
    --version reports the pinned npm version when no Python package
    metadata exists (the anonymous Tack install). Installed Python
    metadata below always wins, keeping uv/pip installs unchanged.
    """
    import json
    from pathlib import Path

    try:
        manifest = Path(__file__).resolve().parents[2] / "package.json"
        with open(manifest, encoding="utf-8") as fh:
            data = json.load(fh)
        if data.get("name") == "@not-so-fat/quest-board" \
                and isinstance(data.get("version"), str) and data["version"]:
            return data["version"]
    except Exception:
        pass
    return "0.1.0"


try:
    from importlib.metadata import version as _pkg_version

    __version__ = _pkg_version("quest-board")
except Exception:  # source tree without installed metadata
    try:
        from ._version import __version__  # type: ignore[import-not-found]
    except Exception:
        __version__ = _bundled_npm_version()
