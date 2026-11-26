# End-to-end tests

## Local notes safety suite

Use this suite for the standalone local notes server. It builds its own server
and uses disposable workspaces, tokens, and ports. No `.env`, Telegram
account, or existing notes directory is needed.

```sh
go vet ./...
go test -race ./...
npm ci --prefix tests
cd tests
npx playwright install --with-deps chromium firefox
npm test
```

The browser matrix covers Chromium and Firefox, native and in-memory file
storage, and empty and populated workspaces. Assertions check actual note and
conflict-copy contents on disk, as well as browser state. Failed fixtures and logs are
retained under `/tmp/files-md-safety-*`; successful fixtures are cleaned up.
Set `BROWSER=chromium` or `BROWSER=firefox` to narrow the matrix.

The `Notes safety` GitHub Actions workflow runs race-enabled Go tests, vet,
and both browser variants on pushes and pull requests. See
[`cmd/local-server/README.md`](../cmd/local-server/README.md) for the storage
contract and recovery information.

`make e2e` runs this same maintained suite. It never stops an unrelated server
or uses an existing notes folder. The tests include read-only startup before a
verified disk connection, persistent authentication, independent project tabs,
eight background tabs, per-tab browser folder selections, and native draft
recovery in addition to the save/conflict/archive checks.

## Sync resilience coverage

`npm test` first runs `note-core.test.cjs`: deterministic coordinator, journal,
identity, and shared storage-contract tests. These control I/O completion and
advance a manual timeout clock, so races can be reproduced without timing sleeps.
Run them independently with `npm run test:unit --prefix tests` from the repository
root. The browser suite then tests the integrated app against disposable servers.
See [the architecture and recovery flow](sync-flow.md) for module boundaries.

The maintained suite checks saved bytes, surviving recovery records, and editor
state, rather than treating a successful HTTP response as proof of safety.

| Failure or interleaving | Expected behavior | Coverage |
| --- | --- | --- |
| Three tabs edit the same starting version | Every edit survives in the note or a conflict copy; later editing converges | `verifyCompetingTabs` |
| Another tab recovers a still-active tab's draft | Acknowledging the recovered draft cannot erase newer typing in its owner | `verifyLiveDraftRecovery` |
| Remote deletion finishes while the user types | Keep the editor and journal; preserve the edit in Conflicts without resurrecting the deleted server file | `verifySnapshotEditRaces` |
| Typing continues during header rename, native save, or native conflict recovery | Accept every keystroke during disk I/O and preserve the latest buffer and recovery copy | `verifyTypingDuringSave` |
| HTTP 503, truncated JSON, lost write acknowledgement | Retain drafts, release the sync lock, retry without duplicate notes | `verifyNetworkRecovery` |
| Move commits but the response is lost, followed by reload | Replay safely without restoring the source or duplicating the destination | `verifyNetworkRecovery` |
| Connection stalls before headers or during the response body | Abort after 15 seconds, retain the draft, allow subsequent sync | `verifyStalledSync` |
| Session check stalls during startup | Finish startup read-only after 15 seconds and recover on reconnect | `verifyStalledStartup` |
| Another tab emits storage events before app scripts finish loading | Ignore early lifecycle events safely and initialize from current shared state | `verifyEventsDuringStartup` |
| A stale delete or move meets an external edit | Cancel source deletion, restore the disk copy, and retain that decision after reload | `verifyStaleDeletionRecovery` |
| Backend stops while typing and restarts | Persist pending edits, reuse authentication, and save after reconnect | `verifyServerRestart` |
| Internet is fully unavailable during app reload | Cached app retains server-workspace mode; recovered text is read-only until a fresh connection is verified | `verifyOfflineAppReload` |
| Two tabs choose the same new folder and edit the same file | Share one workspace identity, serialize saves, and preserve both versions | `verifyNativeConcurrentEdits` |
| Recovery filename already exists | Preserve it and reuse a stable alternative on repeated requests | `TestNotesConflictRetryWithOccupiedRecoveryName` |
| Writing a conflict copy fails | Acknowledge nothing, retain original files, and perform no requested deletions | `TestNotesConflictPreservationFailureDoesNotAcknowledgeOrDelete` |
| Header rename, move, reload, external rename, then deletion/recreation | Retain the note ID through moves; retire a confirmed deletion and give the new note its own identity | `verifyStableNoteIdentity` |
| Reload with a prepared move, a subsequently edited source, or a pre-upgrade journal | Replay safely, cancel stale deletion without blocking unrelated saves, and preserve legacy drafts | `verifyMoveIntentRecovery` |
| Native move stops after writing the destination, then the note is deleted/recreated | Verify the destination before removal; acknowledge completed operations and correctly retire identities | `verifyNativeMoveIntentRecovery` |
| Delete from the second pane while the first contains unsaved text | Release the mutation queue before navigation; preserve and save the first pane | `verifyStableNoteIdentity`, `verifyNativeMoveIntentRecovery` |
| New native typing arrives between a recovery record's comparison and retirement | The newer revision has a separate key and remains recoverable | `verifyNativeMoveIntentRecovery` |

The resilience and architecture checks live in `tests/sync-resilience.cjs` and
`tests/note-architecture.cjs`. The full offline reload
and selected-folder checks run in Chromium's default-storage fixture, which has
a real service worker and File System Access handles. Other resilience checks
run in both Chromium and Firefox, with default and forced-memory storage. The
runner records JavaScript errors from every tab, including secondary tabs.

For a focused run, select one or more check names (unknown names fail):

```sh
CHROMIUM_BIN=/usr/bin/chromium BROWSER=chromium \
  SAFETY_CHECKS=verifySnapshotEditRaces,verifyCompetingTabs npm test --prefix tests
```

The full fixture deadline is ten minutes, including the three real 15-second
network timeouts. `SAFETY_FIXTURE_TIMEOUT_MS` can override it on slower machines.
Two isolated browser fixtures run at once by default (`SAFETY_WORKERS` overrides
this), keeping filesystem-heavy tests from competing across too many browser
processes. Each fixture still exercises its own simultaneous tabs.
Always run the full matrix after focused fixes.

### Limits of the evidence

- Safari, mobile lifecycle behavior, and operating-system folder-picker dialogs
  are not automated here. Native-folder tests use real browser filesystem
  handles with a simulated picker.
- Tab eviction is modeled by closing without unload; true browser-process and
  machine power-loss durability are not established by these tests.
- External programs do not share the app's locks. Version checks
  reduce risks, but do not create a transaction with other filesystem writers.
- Notes are limited to 5 MB and sync requests to 10 MB. Large-workspace and
  large-offline-batch performance are not covered by this correctness suite.
- Browser drafts require working browser storage. Clearing site data removes
  unsynced drafts. Historical recovery depends on independently configured
  storage backups/versioning.

## Historical upstream specs

The `*.spec.js` files are retained for reference to the original application.
They assume its demo startup and legacy sync protocol, so they are not the
acceptance suite for this fork. If developing those historical features, run
`npm run test:legacy` (or `test:legacy:headed`, `test:legacy:ui`,
`test:legacy:debug`) with a separately configured disposable legacy server.
`make legacy-e2e test="name"` and `make legacy-e2eh test="name"` are convenience
wrappers; they do not start or stop backend servers. Those specs can replace
contents under the repository's `storage/<worker>/` directories; never point
that legacy setup at a real notes workspace.
