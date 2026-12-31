Read [ARCHITECTURE.md](ARCHITECTURE.md) first.

Use Node 22+ and Python 3.10+. Run commands from the repository root.
For a local Python install, use a virtual environment and `pip install .`.

- `bash tests/run.sh` runs the root suite, including parity and public-data checks.
- `npm test --prefix runtime` runs the Node suite. See the [runtime guide](runtime/README.md#running).
- `bash tests/tack-install.sh` exercises a clean renderer install.
- `bash tests/tagged-install.sh` checks the packed runtime candidate.

Use invented fixtures only. Keep real names, hosts, addresses, room IDs,
screenshots and credentials out of commits. See [the release review](docs/SECURITY-REVIEW.md).
Use the real pinned service for caller integration tests.
Consult [status invariants](docs/status-invariants.md) before changing work views.
Update the architecture in the same PR for ownership, contract or deployment changes.
