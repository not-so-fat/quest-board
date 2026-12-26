#!/usr/bin/env bash
# Owner-free scan: this public repo must never gain owner data. A file
# fails when it matches a structural pattern (tailwind-range IPv4
# address, Huddo room id, concrete ts.net hostname outside an example,
# or an image), or when it contains a name from the invented-owner
# denylist (tests/owner-free.denylist) outside the fixture directory.
# The patterns are written as patterns, so this file holds no address,
# room id or hostname of its own. Env seams: OWNER_FREE_ROOT,
# OWNER_FREE_SCAN_ONLY=1 (skip the fixture cases below).
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
ROOT="${OWNER_FREE_ROOT:-$REPO_ROOT}"
SCAN_ONLY="${OWNER_FREE_SCAN_ONLY:-0}"
DENYLIST_FILE="$SCRIPT_DIR/owner-free.denylist"

TAILNET_RE='(^|[^0-9])100\.(6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\.[0-9]{1,3}\.[0-9]{1,3}([^0-9]|$)'
HUDDO_RE='(^|[^A-Za-z0-9_])sp_([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}|[0-9a-fA-F]{32,})'
TSNET_RE='[A-Za-z0-9][A-Za-z0-9-]*\.ts\.net'
RASTER_RE='\.(png|jpe?g|gif|webp|bmp|ico|tiff?|avif)$'

if ! ROOT="$(cd "$ROOT" && pwd)"; then
  echo "owner-free: cannot enter OWNER_FREE_ROOT" >&2
  exit 2
fi

WORK="$(mktemp -d "${TMPDIR:-/tmp}/owner-free.XXXXXX")" || exit 2
trap 'rm -rf "$WORK"' EXIT

DENY_CLEAN="$WORK/denylist.clean"
sed -e 's/^[[:space:]]*//' -e '/^#/d' -e '/^$/d' "$DENYLIST_FILE" > "$DENY_CLEAN" || exit 2

list_files() {
  local out="$1"
  : > "$out"
  if [ -d "$ROOT/.git" ]; then
    (cd "$ROOT" && git ls-files --cached --others --exclude-standard) |
      while IFS= read -r rel; do
        [ -n "$rel" ] && printf '%s/%s\n' "$ROOT" "$rel"
      done > "$out"
  else
    find "$ROOT" \( -path "$ROOT/.git" -prune \) -o -type f -print | sort > "$out"
  fi
}

scan_tree() {
  local out="$1" f rel base ext bad ts_hits
  : > "$out"
  list_files "$WORK/all.txt"
  while IFS= read -r f; do
    [ -f "$f" ] || continue
    rel="${f#$ROOT/}"
    bad=0
    base="${rel##*/}"
    ext="$(printf '%s' "${base##*.}" | tr '[:upper:]' '[:lower:]')"
    case "$ext" in
      png|jpg|jpeg|gif|webp|bmp|ico|tif|tiff|avif) bad=1 ;;
    esac
    case "$rel" in
      docs/*)
        case "$ext" in
          png|jpg|jpeg|gif|webp|svg|bmp|ico|tif|tiff|avif) bad=1 ;;
        esac
        ;;
    esac
    if grep -I -q -E "$TAILNET_RE|$HUDDO_RE" "$f"; then bad=1; fi
    ts_hits="$(grep -I -E -o "$TSNET_RE" "$f" 2>/dev/null || true)"
    if [ -n "$ts_hits" ] && grep -q -v -i '^example' <<< "$ts_hits"; then
      bad=1
    fi
    # Denylist: invented-owner names may appear only in the denylist
    # itself and under tests/fixtures/ (the invented-owner fixture).
    case "$rel" in
      tests/owner-free.denylist|tests/fixtures/*) ;;
      *)
        if [ -s "$DENY_CLEAN" ] && grep -I -q -F -f "$DENY_CLEAN" "$f"; then
          bad=1
        fi
        ;;
    esac
    if [ "$bad" -eq 1 ]; then printf '%s\n' "$rel" >> "$out"; fi
  done < "$WORK/all.txt"
  sort -u "$out" > "$out.sorted" && mv "$out.sorted" "$out"
}

scan_tree "$WORK/failing.txt"
if [ -s "$WORK/failing.txt" ]; then
  while IFS= read -r p; do
    echo "owner-free: FAIL $p (owner-data pattern)"
  done < "$WORK/failing.txt"
  echo "owner-free: FAILED" >&2
  exit 1
fi
echo "owner-free: ok (no owner-data patterns in tree)"
[ "$SCAN_ONLY" = "1" ] && exit 0

# Fixture cases, all with invented values built at runtime. Each runs
# this script scan-only against a temp tree, so no recursion.
fails=0
ok() { echo "ok    $*"; }
fail() { echo "FAIL  $*"; fails=$((fails + 1)); }
FX="$WORK/fixture"
mkdir -p "$FX/clean" "$FX/struct/docs" "$FX/deny/tests" "$FX/fixtureonly/tests/fixtures"
printf 'nothing owner-specific here\n' > "$FX/clean/note.txt"
cp "$FX/clean/note.txt" "$FX/deny/note.txt"
cp "$FX/clean/note.txt" "$FX/fixtureonly/tests/fixtures/note.txt"
DENY_WORD="$(sed -n '1p' "$DENY_CLEAN")"
printf 'please ask %s about this\n' "$DENY_WORD" > "$FX/deny/bad.txt"
printf 'fixture owner %s is invented\n' "$DENY_WORD" > "$FX/fixtureonly/tests/fixtures/snap.json"
printf 'addr %s\n' "$(printf '100.%s.%s.%s' '99' '1' '2')" > "$FX/struct/ip.txt"
printf 'room %s\n' "$(printf 'sp_%s' '01234567-89ab-cdef-0123-456789abcdef')" > "$FX/struct/room.txt"
ts_word='t'; ts_word="${ts_word}s"
printf 'host invented-node.%s.net\n' "$ts_word" > "$FX/struct/tsname.txt"
: > "$FX/struct/docs/picture.png"
: > "$FX/struct/screenshot.jpg"

FX_OUT="$WORK/fixture.out"
run_fixture() {
  if OWNER_FREE_SCAN_ONLY=1 OWNER_FREE_ROOT="$1" \
      bash "$SCRIPT_DIR/owner-free.sh" > "$FX_OUT" 2>&1; then
    FX_RC=0
  else
    FX_RC=$?
  fi
}
named() { grep -qF "$1" "$FX_OUT"; }

run_fixture "$FX/clean"
if [ "$FX_RC" -eq 0 ]; then
  ok "fixture clean tree passes"
else
  fail "fixture clean tree: exit $FX_RC"; cat "$FX_OUT"
fi

run_fixture "$FX/deny"
if [ "$FX_RC" -ne 0 ] && named 'FAIL bad.txt'; then
  ok "fixture denylist: invented-owner name outside fixtures named, scan exited nonzero"
else
  fail "fixture denylist: exit $FX_RC, want nonzero naming bad.txt"; cat "$FX_OUT"
fi

run_fixture "$FX/fixtureonly"
if [ "$FX_RC" -eq 0 ]; then
  ok "fixture invented owner under tests/fixtures passes"
else
  fail "fixture invented owner under tests/fixtures: exit $FX_RC"; cat "$FX_OUT"
fi

run_fixture "$FX/struct"
struct_ok=1
[ "$FX_RC" -ne 0 ] || struct_ok=0
for want in 'FAIL ip.txt' 'FAIL room.txt' 'FAIL tsname.txt' \
    'FAIL docs/picture.png' 'FAIL screenshot.jpg'; do
  named "$want" || struct_ok=0
done
if [ "$struct_ok" -eq 1 ]; then
  ok "fixture structural: tailnet address, Huddo room id, ts.net name and images all named"
else
  fail "fixture structural: exit $FX_RC or a named file missing"; cat "$FX_OUT"
fi

[ "$fails" -eq 0 ] || exit 1
echo "owner-free: all fixture cases passed"
