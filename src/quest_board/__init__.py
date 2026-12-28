"""Render quest-board-snapshot/1 documents as a board page."""
from pathlib import Path


def _bundled_npm_version():
    """Version from the sibling package.json in the npm tarball, or None.

    The npm package bundles this source tree next to its manifest
    (`<package root>/src/quest_board/`), so the manifest sits two
    levels above this file. Returns None outside that layout: an
    installed Python package has no package.json there, and the
    generated `_version.py` shipped beside this file (see
    __version__ below) marks the Python-install layout.
    """
    try:
        manifest = Path(__file__).resolve().parents[2] / "package.json"
        with open(manifest, encoding="utf-8") as fh:
            import json
            data = json.load(fh)
        if data.get("name") == "@not-so-fat/quest-board" \
                and isinstance(data.get("version"), str) and data["version"]:
            return data["version"]
    except Exception:
        pass
    return None


def _has_generated_version():
    """True when setuptools_scm's `_version.py` sits beside this file."""
    try:
        return Path(__file__).resolve().with_name("_version.py").is_file()
    except Exception:
        return False


_bundled = _bundled_npm_version()
if _bundled is not None and not _has_generated_version():
    # npm layout: the sibling manifest is the pinned version this
    # bundle claims. It must win over any Python `quest-board`
    # metadata found elsewhere on sys.path, which may be an older
    # uv/pip install that the npm command is not running.
    __version__ = _bundled
else:
    try:
        from importlib.metadata import version as _pkg_version

        __version__ = _pkg_version("quest-board")
    except Exception:  # source tree without installed metadata
        try:
            from ._version import __version__  # type: ignore[import-not-found]
        except Exception:
            __version__ = _bundled or "0.1.0"
