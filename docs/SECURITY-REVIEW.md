# Security review: public npm release of quest-board

Redacted review for publishing `@not-so-fat/quest-board` (MIT) as a
thin npm entry point backed by the bundled Python renderer in this
repository. No sensitive values appear in this document: concrete
addresses, hostnames, room identifiers, personal paths and token
values are described by category only.

## Release decision

**Clear to publish, subject to the operator steps below.** The
reviewed tree at the PR head contains no real secrets or owner data;
a safe core (the `quest_board` renderer) remains once the
quest-service package and test fixtures are excluded. The npm
tarball ships only the renderer, a dependency-free Node shim and
package metadata. No private module is fetched, required, or
referenced at install time or run time.

Publication itself is an operator action, not part of this change
(see "Operator handoff"). If any check below fails on the exact
tree being published, stop: do not publish that tree.

## Scope and method

Reviewed at `package.json` version `0.1.1`, against the full
repository history reachable from the PR head (17 commits):

- Working tree: `bash tests/owner-free.sh` (structural owner-data
  patterns plus the invented-owner denylist) — passed, including
  its own self-tests; targeted greps for credential-shaped strings
  (cloud key IDs, GitHub tokens, private-key headers, bearer-token
  literals), personal home paths, vault-style paths, tailnet-range
  addresses, room identifiers and concrete tailnet hostnames.
- Full Git history: the same greps over `git log --all -p`. The
  only structural-pattern hit in history is the scanner's own
  descriptive pattern text in the README and the scan script;
  no concrete address, hostname or room identifier was found.
  Credential-shaped pattern hits in history: none.
- Packed artifact: `npm pack --dry-run --json` from the repository
  root — 13 files: `LICENSE`, `README.md`, `package.json`,
  `bin/quest-board.js`, and nine files under `src/quest_board/`
  (five Python modules, the assets package marker, CSS and JS).
  No tests, no `quest_service`, no caches, no generated version
  file, no VCS or configuration files. `bash tests/tack-install.sh`
  re-checks this inventory on every run against an exact allowlist
  (any added or missing file fails) and self-tests the checker
  against a deliberately defective pack listing containing a
  private service module and an unrelated added file, proving the
  exclusion assertion reaches its check.
- Code paths: the board server, snapshot fetching/validation, the
  quest-service HTTP layer and CLI defaults, the new npm shim, and
  every subprocess invocation reachable from the shipped renderer.

## Findings

### Secrets, credentials and owner data

- No real credentials, tokens, passwords, private keys or API
  secrets were found in the tree, in history, or in the packed
  files listed above.
- The only token-shaped strings in the repository are invented
  fixture values (a `qs-fixture-` family) inside the fake-server
  fixtures and a dummy secret in one conformance test. They belong
  to an in-memory fake seeded for tests; they are not credentials
  for any running system. The fake-fixture file lives under the
  quest-service package, which is excluded from the npm tarball.
- No owner name (outside the invented fixture owner under
  `tests/fixtures/`), personal hostname, tailnet address, room
  identifier, or personal/vault path was found. Fixtures use the
  invented owner only, enforced by `tests/owner-free.sh`.

### Authentication and admin secrets

- The shipped renderer (`quest-board serve`) has no authentication
  of its own. It is a local rendering server: safety comes from
  its loopback default (below), not from a login. Operators who
  need remote access must put it behind an authenticated reverse
  proxy; the `--host` option is an explicit opt-in to do otherwise.
- Live mode forwards an operator-supplied bearer token (flag,
  token file, or environment) only to the operator-configured
  quest-service URL, only on the scoped board read. The token is
  never logged by the board server and never rendered into pages.
- The quest-service package (Python installs only; not in the npm
  tarball) requires bearer tokens on every route, checks scopes
  and leader binding, and generates real token secrets with a
  cryptographic RNG. Token secrets are stored in the service's
  SQLite store, so operators must protect that database file like
  a credential store. The packaged fake seeds known fixture
  tokens including an admin-scoped one — the fake is a test
  double for loopback use; never expose it beyond loopback and
  never seed a real deployment from fixture files.
- There are no hard-coded admin secrets anywhere in shipped code.

### Ports and binding

- `quest-board serve` defaults to host `127.0.0.1`, port `8765`;
  `quest-service serve`/`fake` likewise default to loopback. No
  shipped default binds all interfaces. There is no port scanning,
  discovery, or outbound listener beyond the configured server.
- `tests/tack-install.sh` starts the npm-installed board with no
  `--host` flag and asserts the printed bound address is loopback
  and the synthetic page renders.

### Install hooks and the npm shim

- `package.json` declares no `dependencies` and no `scripts` at
  all: there is no preinstall, install, postinstall or prepare
  hook, so `npm install` executes no repository code beyond
  placing files. Publishing uses `publishConfig.access: public`
  under the MIT licence in `LICENSE`.
- `bin/quest-board.js` makes no network calls and spawns no shell.
  It probes candidate interpreters for Python >= 3.10 (or honours
  `QUEST_BOARD_PYTHON`), then runs a fixed `python -E -s -c`
  bootstrap with the caller's arguments passed through untouched.
  The `-E -s` flags make the interpreter ignore `PYTHON*`
  environment variables (including a caller `PYTHONPATH` carrying
  a `sitecustomize` startup hook or a conflicting `quest_board`
  package, which would otherwise run before any bootstrap code)
  and the per-user site-packages. The bootstrap additionally
  removes the caller's directory (`""`/cwd) from `sys.path` and
  puts the bundled `src/` tree first before loading
  `quest_board`, so a `quest_board` package in the invocation
  directory cannot shadow the pinned bundled renderer (as
  `python -m` with `PYTHONPATH` would allow). If no suitable
  Python exists it prints the prerequisite and exits nonzero
  without fetching anything. The bundled renderer is
  standard-library only, so a stock Python installation is
  sufficient.
- The pinned renderer is the bundled `src/quest_board/` tree at
  this package's version: in the npm layout (sibling `package.json`,
  no generated `_version.py`) `--version` reports the npm package
  version even when older Python `quest-board` metadata is present
  elsewhere on `sys.path`; uv/pip installs (generated
  `_version.py` / installed metadata, no sibling manifest) keep
  reporting their installed Python version. Existing Python/uv
  installs are behaviourally unchanged.

### Paths that could expose the user's machine

- The only subprocesses the shipped renderer runs are the
  operator-configured snapshot command and action command. Both
  run without a shell (`shlex`-split argv). Their trust boundary
  is the operator's own configuration: whoever can reach the
  board server can trigger the configured action command via
  `POST /actions/<name>` (action names restricted to a strict
  pattern, bodies must be JSON objects). This is another reason
  the loopback default matters — do not bind `--host` to a public
  interface without an authenticating proxy in front.
- No telemetry, analytics, update checks, or third-party endpoints
  exist in the shipped renderer. The only outbound HTTP is the
  operator-configured quest-service board read in live mode.
- Rendered snapshot strings are HTML-escaped (attribute-safe) in
  the page generator, so snapshot content cannot inject markup
  into the served page through the title/quest fields.
- The shim reads no configuration files, writes nothing to disk,
  and sets no `PYTHONPATH` of its own; it launches Python with
  `-E -s` and the bootstrap puts the bundled tree first on
  `sys.path` regardless of the caller's directory or environment.
  Nothing in the npm package reads cloud credentials,
  SSH keys, browser profiles, or home-directory state.

### Private / concerning features kept out of the public package

- The entire `quest_service` package — including its fake-server
  fixture data with known fixture tokens, its SQLite token store
  and the `quest`/`quest-service` commands — is excluded from the
  npm tarball and from the npm dependency graph (there are no
  dependencies at all). It remains available through the existing
  Python/uv install, unchanged.
- No owner configuration, snapshot producers, action commands,
  tokens, or private fixtures are referenced by the tarball or
  the shim. The Tack install test installs with an empty HOME,
  empty npm cache, empty npmrc and ambient tokens unset, and
  renders a synthetic `quest-board-snapshot/1` document with no
  owner state.

## Evidence

- `bash tests/owner-free.sh` — passed (tree scan plus fixture
  self-tests).
- `npm pack --dry-run --json` — the 13-file inventory above.
- `bash tests/tack-install.sh` — passed in this session (macOS):
  pack, exact-inventory assertions (plus the defective-pack
  self-test), offline `--ignore-scripts` install from the packed
  tarball into an empty home/cache, `--help` exit 0, `--version`
  equals the package version (including with an older Python
  `quest-board` dist-info on `PYTHONPATH` and in the interpreter's
  site-packages, and when invoked from a directory containing a
  conflicting `quest_board` module or with a caller `PYTHONPATH`
  carrying `sitecustomize`/conflicting-module hooks, neither of
  which may shadow the bundled renderer), synthetic snapshot
  validates and renders, default bind is loopback.
  CI additionally runs the same script on Ubuntu 24.04 and macOS.
- Full history greps as described under "Scope and method".

## Operator handoff (before and at publication)

1. Publish only a tarball packed from the reviewed commit
   (`npm pack`), from a tree whose `tack-install.sh` and
   `owner-free.sh` runs are green on that exact commit. Record
   the version, commit SHA and tarball integrity
   (`npm view @not-so-fat/quest-board@<version> dist.integrity`)
   in the release record, then bump downstream pins (including
   any `core/versions.env`-style pin files and the Tack pin)
   through the existing release process, with fresh install and
   upgrade evidence on Ubuntu 24.04 and macOS.
2. History hygiene: this repository's scanned history is clean,
   so an npm-only release from the reviewed tarball is safe. If
   a different mirror or checkout of this project is ever found
   to contain secrets or owner data in its history, do not
   publish or mirror that history: cut a clean fresh root (or
   publish npm-only from a freshly packed tarball of a clean
   tree), and escalate the exposure privately for containment
   and credential rotation instead of disclosing values anywhere.
3. Anonymous verification after publication, on a fresh machine
   with no credentials: `npm view @not-so-fat/quest-board@<version>
   version license`, `npm install @not-so-fat/quest-board@<version>`
   against the public registry, then
   `node_modules/.bin/quest-board --help` (exit 0). Attach the
   redacted logs to the release record.

## Residual risk

The residual risks are operator-configuration risks, not package
surprises: binding the board server to a non-loopback interface
exposes an unauthenticated page and action endpoint; the
quest-service SQLite file holds token secrets at rest; and the
fake server's fixture tokens are public knowledge by design. The
README states the loopback default and the prerequisites; the
npm package adds no new exposure beyond the existing Python
renderer.
