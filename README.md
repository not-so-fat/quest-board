# quest-board

Track work with the quest service and open the board to see progress and answer questions.
For module boundaries, interfaces and releases, see [ARCHITECTURE.md](ARCHITECTURE.md).
For how quests and objectives work, see the [quest model](docs/quest-model.md).

## Install

For the service and board together, use Node 22 or newer.

```sh
npm install -g @not-so-fat/quest-service
quest-service --version
quest-service serve --db quest.db
```

To load access tokens at startup, pass `--token-file` with a private JSON seed file.
For an existing service, ask the operator for your leader name and scoped token.

For just the board, use Node 18 or newer and Python 3.10 or newer on PATH.
Set `QUEST_BOARD_PYTHON` to select a specific interpreter.

```sh
npm install -g @not-so-fat/quest-board
quest-board --help
```

Choose one global install because both provide the `quest-board` command.
For a Python installation from a checkout, run `pip install .` in a virtual environment.

## Serve

From a checkout, try the sample data without credentials.

```sh
quest-board validate tests/fixtures/snapshot.json
quest-board serve --snapshot-cmd "cat tests/fixtures/snapshot.json"
```

Open [the local board](http://127.0.0.1:8765/). Stop it with Ctrl-C before
switching to a live board. Replace `mara` with your leader name and save
the token alone in the file below.

```sh
quest-board serve --quest-url http://127.0.0.1:1913 --leader mara \
  --quest-token-file ~/.config/quest-board/token
```

Keep the board on loopback. To enable a custom action handler, add
`--action-cmd "./my-action-command"`. See the [board reference](runtime/README.md#board)
for action handling and troubleshooting.

## Schedule a routine

Use a token with permission to create routines. To run due routines automatically,
start the service with `--routine-tick-interval 60`.

```sh
export QUEST_SERVICE_URL=http://127.0.0.1:1913
export QUEST_SERVICE_TOKEN_FILE="$HOME/.config/quest/token"
quest routines create --leader mara --id morning-check --title "Morning check" \
  --schedule "daily 06:00" --timezone America/Los_Angeles \
  --instructions "Run the morning check and report what changed." \
  --set done_tier='"verified"' --set done_check='"the check run is verified"'
quest routines list --leader mara
```

Use `quest routines tick --leader mara` for a one-time check of due routines.
