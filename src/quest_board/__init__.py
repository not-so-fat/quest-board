"""Render quest-board-snapshot/1 documents as a board page."""

try:
    from importlib.metadata import version as _pkg_version

    __version__ = _pkg_version("quest-board")
except Exception:  # source tree without installed metadata
    try:
        from ._version import __version__  # type: ignore[import-not-found]
    except Exception:
        __version__ = "0.1.0"
