"""quest-board CLI: --version, serve, and validate."""
import argparse
import json
import sys

from . import __version__
from .server import make_server
from .snapshot import SnapshotError, run_snapshot_cmd, validate_snapshot


def main(argv=None):
    parser = argparse.ArgumentParser(
        prog="quest-board",
        description="Render a quest-board-snapshot/1 document as a board page.",
    )
    parser.add_argument("--version", action="store_true", help="print version and exit")
    sub = parser.add_subparsers(dest="command")

    serve = sub.add_parser("serve", help="serve the board page over HTTP")
    serve.add_argument("--snapshot-cmd", required=True,
                       help="command (no shell) that prints a snapshot JSON document")
    serve.add_argument("--action-cmd", default="",
                       help="optional command that receives POST /actions/<name> JSON on stdin")
    serve.add_argument("--host", default="127.0.0.1")
    serve.add_argument("--port", type=int, default=8765)

    validate = sub.add_parser("validate", help="validate a snapshot file")
    validate.add_argument("path")

    args = parser.parse_args(argv)
    if args.version:
        print(__version__)
        return 0
    if args.command == "serve":
        server = make_server(args.snapshot_cmd, args.action_cmd, args.host, args.port)
        host, port = server.server_address[:2]
        print(f"quest-board {__version__} listening on http://{host}:{port}", file=sys.stderr)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass
        finally:
            server.server_close()
        return 0
    if args.command == "validate":
        try:
            with open(args.path, encoding="utf-8") as fh:
                validate_snapshot(json.load(fh))
        except (OSError, json.JSONDecodeError, SnapshotError) as exc:
            print(f"invalid snapshot: {exc}", file=sys.stderr)
            return 1
        print("ok")
        return 0
    parser.print_usage(sys.stderr)
    return 2


if __name__ == "__main__":
    raise SystemExit(main())
