# Security review: public npm release of quest-board

Redacted review for publishing `@not-so-fat/quest-board` (MIT) as a
thin npm entry point backed by the bundled Python renderer in this
repository. No sensitive values appear in this document: concrete
addresses, hostnames, room identifiers, personal paths and token
values are described by category only.

## Release decision

**Clear to publish the npm tarball, subject to the operator steps
below — and only the tarball.** The reviewed tree at the reviewed
commit below contains no real secrets or owner data in its file
contents; a safe core (the `quest_board` renderer) remains once the
quest-service package and test fixtures are excluded. The npm
tarball ships only the renderer, a dependency-free Node shim and
package metadata. No private module is fetched, required, or
referenced at install time or run time.

The repository is public. On 2026-12-28 the owner accepted the
tailnet hostname in the co-author trailer of commit `83009d3` as
a known public exposure and chose to retain the existing history.
This decision covers that finding only. Do not mirror the history
publicly or include Git metadata in the npm tarball.

Publication itself is an operator action, not part of this change
(see "Operator handoff"). If any check below fails on the exact
tree being published, stop: do not publish that tree.

## Scope and method

Reviewed at `package.json` version `0.1.1` against the full
repository history reachable from the reviewed commit:

<<<<<<< HEAD
reviewed-sha: 732cc686dd85404a5d8f313e96dc7d22029fbdec
reviewed-commit-count: 97
metadata-host-commits: 25
message-host-commits: 12

`reviewed-commit-count` is `git rev-list --count <reviewed-sha>`
(re-verified in repair round 4; an earlier draft of this review
stated a smaller count, which was wrong). `metadata-host-commits`
is the number of those 97 commits whose author or committer email
domain is a local-network or tailnet hostname (category only; no
address values are recorded). `message-host-commits` is the
number of those 97 commits whose message carries a structural
=======
reviewed-sha: d408e1d192ab320f9ad8de6399c82e1285e7481b
reviewed-commit-count: 94
metadata-host-commits: 22
message-host-commits: 12

`reviewed-commit-count` is `git rev-list --count <reviewed-sha>`. `metadata-host-commits`
is the number of those 94 commits whose author or committer email
domain is a local-network or tailnet hostname (category only; no
address values are recorded). `message-host-commits` is the
number of those 94 commits whose message carries a structural
>>>>>>> origin/main
pattern in a `Co-authored-by:` identity trailer (same category
only rule). At the earlier main commit `b17c161`, the scan
found 19 host-mail commits and 12 trailer commits across 80 commits.
PR #37 added three host-mail commits with no new host domains.
Credential-shaped patterns in trailer lines are not
part of this categorical exception: `messages_dirty` in the scan
script scans trailer lines for credential patterns on every
commit, so a credential-shaped co-author trailer fails the gate
even though a host-like structural trailer is only counted.
<<<<<<< HEAD
The NOT-1653, NOT-1658 and NOT-1678 reviews include the latest
mainline merge, CLI regression tests, routine scheduling tests
and tests for stale quests and interrupted attempts. This review also covers chat labels and ledger matching. It
also covers Quest lead routing (NOT-1689): the plain lead label,
the effective-route fallback to main, and takeover history. The full history scan covers diff content, commit
messages and metadata categories at the reviewed commit.
Commits after the reviewed SHA are
documentation-and-test-only corrections; more commits than the
97 at the reviewed SHA are reachable from the final PR head, and
`tests/security-review-scan.sh` scans that head's full diff
=======
The reviewed SHA is the merge of PR #37 on main.
`tests/security-review-scan.sh` scans the full diff
>>>>>>> origin/main
content, every commit message reachable from HEAD, and the
author/committer mail-domain categories of every commit reachable
from HEAD (requiring the host-mail count through HEAD to still
match the recorded count, and likewise requiring the
co-author-trailer count through HEAD to still match
`message-host-commits` -- that identity-trailer category is
counted rather than prose-scanned, so a new host-like trailer on
a tip commit still fails the gate until re-reviewed), and
additionally pattern-scans the
author/committer names and full emails of every commit after the
reviewed SHA through HEAD -- so a sensitive value in a tip
commit's message, author name, or email local-part cannot leave
the release gate green -- as well as re-deriving the count and
metadata categories at the reviewed SHA, so the record cannot
drift from the history -- including at the tip -- without a test
failure. The commit carrying this re-recorded scope is itself beyond
it and is covered by those through-HEAD scans when they run at
that commit.

- Working tree: `bash tests/owner-free.sh` (structural owner-data
  patterns plus the invented-owner denylist) — passed, including
  its own self-tests; targeted greps for credential-shaped strings
  (cloud key IDs, GitHub tokens, private-key headers, bearer-token
  literals), personal home paths, vault-style paths, tailnet-range
  addresses, room identifiers and concrete tailnet hostnames.
- Full Git history, diff content: the same greps over the
<<<<<<< HEAD
  added/removed lines of `git log -p` for all 97 commits reachable
=======
  added/removed lines of `git log -p` for all 94 commits reachable
>>>>>>> origin/main
  from the reviewed SHA, plus the correction commits' diffs
  through the final head. No concrete tailnet-range address, room identifier,
  tailnet hostname, or personal home path appears in any file
  content in history. Credential-shaped pattern hits in diff
  content: none (see Findings for the invented fixture-token and
  generated-secret-code exceptions, neither of which is a real
  credential). Commit messages reachable from HEAD carry none of
  these patterns in subject or body prose either (twelve counted
  `Co-authored-by:` identity trailers, categorized below, are
  the only structural-pattern exception; credential-shaped
  patterns in trailer lines are scanned for and found nowhere), and no filename ever used in history is a
  credential, vault, or key-file path.
- Full Git history, commit metadata: checked separately (below),
  because author/committer lines are not file content and never
<<<<<<< HEAD
  reach the npm tarball. Twenty-five of the 97 commits at the reviewed
=======
  reach the npm tarball. Twenty-two of the 94 commits at the reviewed
>>>>>>> origin/main
  SHA carry a local-network or tailnet hostname as an email
  domain, and twelve carry a host-like mail domain in a
  `Co-authored-by:` trailer in the message body (identity
  metadata of the same category, brought in by the mainline
  merge and re-reviewed in this round); the rest carry ordinary
  personal-mail or noreply addresses. No credentials or tokens appear in commit metadata.
  Author/committer names and full emails of commits after the
  reviewed SHA are additionally pattern-scanned through HEAD.
  Values are described by category only in this document.
- Re-derivation: `bash tests/security-review-scan.sh` re-checks
  the reviewed-sha / reviewed-commit-count / metadata-host-commits /
  message-host-commits record above against `git rev-list --count`
  and the history, re-scans diff content, commit messages through
  HEAD (co-author identity trailers counted categorically for
  structural patterns and scanned for credential-shaped
  patterns, all other message lines prose-scanned), metadata domain
  categories through HEAD, and author/committer names and emails
  for commits after the reviewed SHA through HEAD, and self-tests
  by corrupting the count, the
  metadata count and the message-trailer count in copies of the
  record and by proving tip commits beyond an older ref are caught
  (message, mail domain, author name, email local-part, a
  categorically counted host-like co-author trailer, and a
  credential-shaped co-author trailer). It runs as part of
  `tests/run.sh`.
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
  secrets were found in the tree, in packed files, or in any file
  content anywhere in history (diff-content scan above).
- The only token-shaped strings in the repository are invented
  fixture values (a `qs-fixture-` family) inside the fake-server
  fixtures and a dummy secret in one conformance test. They belong
  to an in-memory fake seeded for tests; they are not credentials
  for any running system. The fake-fixture file lives under the
  quest-service package, which is excluded from the npm tarball.
- No owner name (outside the invented fixture owner under
  `tests/fixtures/`), personal hostname, tailnet address, room
  identifier, or personal/vault path was found in any file
  content, in the tree or in history. Fixtures use the
  invented owner only, enforced by `tests/owner-free.sh`.

### Commit metadata (history only, never in the tarball)

- Commit author/committer email domains were scanned by category
<<<<<<< HEAD
  for all 97 commits reachable from the reviewed SHA and through
=======
  for all 94 commits reachable from the reviewed SHA and through
>>>>>>> origin/main
  HEAD, author/committer names and full emails of commits after
  the reviewed SHA are pattern-scanned through HEAD, and
  `Co-authored-by:` identity trailers in commit messages are
  counted by the same category. Twenty-five commits carry a
  local-network or tailnet hostname as the author/committer mail
  domain, and twelve (mainline commits brought in by the merges
  recorded at and before the reviewed SHA) carry a host-like mail domain in
  a co-author trailer in the message body; the remaining commits
  carry ordinary personal-mail or noreply addresses. These
  values appear only in `.git` commit metadata (author/committer
  lines and message trailers): not in any tracked file, not in
  the packed tarball (which has no `.git` directory), and not in
  a form the published package can leak. They are
  owner-identifying metadata. See the owner decision above and
  "Operator handoff". No credential, token, or secret value
  appears in commit metadata or commit messages, and no
  structural pattern appears in any message line other than
  those counted co-author identity trailers.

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
- Full-history diff-content and commit-message greps as described
<<<<<<< HEAD
  under "Scope and method" (97 commits at the reviewed SHA, diff
  content, messages and metadata through HEAD), plus
  the commit-metadata category scans (25 of 97 with a local-network
  or tailnet author/committer mail domain, and 12 of 97 with a
  host-like co-author trailer; credential-shaped patterns in
  co-author trailers: none).
- `bash tests/security-review-scan.sh` — passed: re-derives the
  reviewed-sha count (97) and metadata categories from history,
=======
  under "Scope and method" (94 commits at the reviewed SHA, diff
  content, messages and metadata through HEAD), plus
  the commit-metadata category scans (22 of 94 with a local-network
  or tailnet author/committer mail domain, and 12 of 94 with a
  host-like co-author trailer; credential-shaped patterns in
  co-author trailers: none).
- `bash tests/security-review-scan.sh` — passed: re-derives the
  reviewed-sha count (94) and metadata categories from history,
>>>>>>> origin/main
  re-scans diff content and commit messages through HEAD and
  metadata (domain categories, plus author/committer names and
  emails after the reviewed SHA) through HEAD, catches
  deliberately corrupted count,
  metadata and message-trailer values in its self-tests, and
  proves tip commits beyond an older ref are caught (message,
  mail domain, author name, email local-part, a categorically
  counted host-like co-author trailer, and a credential-shaped
  co-author trailer).

## Operator handoff (before and at publication)

1. Publish only a tarball packed from the reviewed tree (the
   reviewed SHA above, plus documentation-and-test-only commits
   on top of it that do not change the packed files), from a tree
   whose `tack-install.sh`, `owner-free.sh` and
   `security-review-scan.sh` runs are green on that exact commit.
   Record
   the version, commit SHA and tarball integrity
   (`npm view @not-so-fat/quest-board@<version> dist.integrity`)
   in the release record, then bump downstream pins (including
   any `core/versions.env`-style pin files and the Tack pin)
   through the existing release process, with fresh install and
   upgrade evidence on Ubuntu 24.04 and macOS.
2. History hygiene: the file contents in this repository's history
<<<<<<< HEAD
   are clean (scan above), but commit metadata on 25 of the 97
=======
   are clean (scan above), but commit metadata on 22 of the 94
>>>>>>> origin/main
   reviewed commits carries local-network or tailnet hostname
   author/committer mail domains, and 12 further reviewed commits
   carry a host-like mail domain in a co-author message trailer. Do not publish or mirror this Git history
   publicly as-is. The cleared release is npm-only: publish the
   freshly packed tarball (no `.git`, no commit metadata) from a
   clean tree. Report new exposures privately for review.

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
renderer. The public history contains the identity metadata
described above. Release clearance covers the npm tarball only.
