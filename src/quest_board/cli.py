"""quest-board CLI: --version, serve, and validate."""
import argparse
import json
import os
import sys

from . import __version__
from .server import make_server
from .snapshot import SnapshotError, validate_snapshot


def _read_token(token, token_file):
    if token_file:
        with open(token_file, encoding="utf-8") as fh:
            return fh.read().strip()
    return token


def main(argv=None):
    parser = argparse.ArgumentParser(
        prog="quest-board",
        description="Render a quest-board-snapshot/1 document as a board page.",
    )
    parser.add_argument("--version", action="store_true", help="print version and exit")
    sub = parser.add_subparsers(dest="command")

    serve = sub.add_parser("serve", help="serve the board page over HTTP")
    serve.add_argument("--snapshot-cmd", default="",
                       help="pre-cutover: command (no shell) that prints a "
                            "snapshot JSON document")
    serve.add_argument("--quest-url", default="",
                       help="live: quest service base URL; every page request "
                            "reads GET /v1/leaders/<leader>/board from it")
    serve.add_argument("--leader", default="",
                       help="live: leader whose scoped board to serve "
                            "(required with --quest-url)")
    serve.add_argument("--quest-token", default=os.environ.get("QUEST_SERVICE_TOKEN"),
                       help="live: bearer token for the quest service "
                            "(default: $QUEST_SERVICE_TOKEN)")
    serve.add_argument("--quest-token-file",
                       default=os.environ.get("QUEST_SERVICE_TOKEN_FILE"),
                       help="live: file holding the bearer token "
                            "(default: $QUEST_SERVICE_TOKEN_FILE)")
    serve.add_argument("--quest-timeout", type=float, default=5,
                       help="live: per-request board timeout in seconds (default 5)")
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
        if bool(args.snapshot_cmd) == bool(args.quest_url):
            print("quest-board serve: pass exactly one of "
                  "--snapshot-cmd and --quest-url", file=sys.stderr)
            parser.print_usage(sys.stderr)
            return 2
        if args.quest_url and not args.leader:
            print("quest-board serve: --leader is required with --quest-url",
                  file=sys.stderr)
            parser.print_usage(sys.stderr)
            return 2
        if args.leader and not args.quest_url:
            print("quest-board serve: --leader requires --quest-url",
                  file=sys.stderr)
            parser.print_usage(sys.stderr)
            return 2
        if args.quest_timeout <= 0:
            print("quest-board serve: --quest-timeout must be positive",
                  file=sys.stderr)
            parser.print_usage(sys.stderr)
            return 2
        try:
            token = _read_token(args.quest_token, args.quest_token_file) \
                if args.quest_url else None
        except OSError as exc:
            print(f"quest-board serve: cannot read token file: {exc}", file=sys.stderr)
            return 2
        server = make_server(
            args.snapshot_cmd, args.action_cmd, args.host, args.port,
            quest_url=args.quest_url, leader=args.leader,
            quest_token=token, quest_timeout=args.quest_timeout)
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
