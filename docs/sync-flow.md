# Note persistence and sync

The local notes application uses a workspace mutation queue, stable browser-side
note identities, revision-specific acknowledgements, and a durable recovery
journal. Markdown files remain plain files; no IDs or metadata are inserted
into their contents.

## Boundaries

| Module | Owns | Dependencies |
| --- | --- | --- |
| `web/note-model.js` | Stable identities, recovery records, compare-and-swap retirement, move intents | Injected key/value storage and ID generator |
| `web/note-coordinator.js` | Mutation ordering and per-note revision state | Note model ID generator; no browser or editor APIs |
| `web/note-storage.js` | Versioned reads, saves, moves, deletions, conflict copies, request deadlines | Injected filesystem or HTTP functions |
| `web/note-workspace.js` | Browser composition, workspace scoping, editor binding, recovery replay | Browser storage, Web Locks, existing filesystem/UI functions |
| `web/local-sync.js` | Batch snapshot reconciliation and server-workspace presentation | Coordinator, server adapter, local mirror |
| `web/native-drafts.js` | Native-folder draft recovery and compatibility with existing records | Shared journal, native adapter, editor integration |

The existing UI flags still guard navigation and media/legacy operations. They
are not the scheduler for coordinated note saves, sync, creation, moves, or
archive/deletion. Those operations enter the workspace queue. Nested operations
must carry its explicit transaction token; unrelated work cannot bypass it.

```mermaid
flowchart TD
    Edit[User typing] --> Journal[Persist edit revision synchronously]
    Journal --> Buffer[Keep editor writable]
    Save[Autosave or explicit action] --> Queue[Workspace mutation queue]
    Queue --> Lock[Native workspace Web Lock when applicable]
    Lock --> Storage[Storage adapter]
    Storage --> Disk[Native files or local notes server]
    Disk --> Ack[Acknowledge captured revision]
    Ack --> Compare{Still the current revision?}
    Compare -->|yes| Retire[Retire exact recovery record]
    Compare -->|no| Keep[Keep newer draft pending]
```

## Revisions and ordering

An edit frame captures `noteId`, path, content, title, expected storage version,
a revision counter, and a unique edit ID. Frames are immutable. A later edit,
even one that returns to the same text through Undo, has a different edit ID.
An acknowledgement may advance the baseline of newer typing, but may only clear
the exact revision it saved. A reply for an old path cannot clear a pending
rename. A failed queue operation releases the lane so a later retry can run.

Each workspace has its own queue and records. Native mutations acquire locks
in one order: the tab queue, then the shared native-folder Web Lock. Internal
save/move/archive work reuses the explicit transaction token. Background timers
avoid piling up duplicate work while a mutation is queued or running.
Post-deletion navigation runs after the queue is released: opening a different
pane can itself require a save and must not wait on its own enclosing operation.

## Identity

The editor and recovery records carry a note ID independently of the current
filename. A registered move updates that ID's location. Recreating a deleted
note or creating a new note at a former path gets a distinct identity.

Metadata lives in browser storage, scoped to the server URL or the selected
native-folder workspace ID. It survives reload and is shared by tabs in that
browser profile. It is not a globally authoritative identity service across
independent browsers. First discovery is deterministic across tabs; moved or
recreated notes use persisted identity records.

For external server-side renames, reconciliation retains identity only when one
missing, clean note and one newly observed note have the same known content
version. Ambiguous matches and notes with pending edits are not guessed. Native
folder identities follow registered app moves; arbitrary external native-folder
renames are discovered as new paths.

## Storage contract

Both adapters expose `read`, `save`, `move`, `remove`, and `preserveConflict`.
Versions are opaque to callers. Writes use an expected version; conflicting
content is kept separately. Retried saves and conflict preservation reuse the
same content/copy. Source deletion follows a successful destination write and
version rechecks. A failure never acknowledges an unsaved revision.

The server adapter additionally supports batched `sync` using the existing
`/notes/sync` protocol. Full snapshots remain the reconciliation mechanism;
incremental sync is a separate future optimization. Its 15-second deadline
covers both response headers and body consumption. The native adapter uses
content hashes and the browser filesystem APIs.

These checks and browser locks do not create an atomic transaction with external
filesystem writers. Historical backups and retention are the responsibility of
the storage setup; the app retains only pending-operation recovery state and
conflict copies.

## Recovery and migration

The shared journal writes replacement records before retiring older ones.
Published draft records are immutable; each new revision gets a separate key.
Retirement compares the precise serialized value originally read, so recovering
another live tab's draft cannot erase its newer typing. A storage failure leaves
older records intact; malformed or unknown records are retained for inspection.
Existing v3 server drafts and native draft records remain readable. New identity
and revision metadata is added without deleting recovery data first.

A move intent contains the source, destination, note identity, expected source
version, content, pending title, and operation phase. It is durable before the
move's destination write. On reload:

- Server moves restore a destination draft and an explicit versioned source
  deletion. The existing batch protocol handles retries, cancelled stale deletes,
  and lost acknowledgements. The intent is retired only after confirmation or
  conflict handling.
- Native moves verify the already-written destination or write it, then recheck
  the source before removal. Replaying after destination persistence is safe.
  Conflicts preserve the browser content and the external source. Drafts follow
  the stable identity through registered moves.

Recovery failures retain the operation record and disable the unavailable folder
until it can be reopened. No recovery operation runs from an invalid or unknown
move-record schema.

## Verification

`npm test --prefix tests` runs the pure model/adapter tests before the Chromium
and Firefox matrix. `npm run test:unit --prefix tests` runs only deterministic
checks using controlled promises and a manual clock; no browser or server is
needed. Browser checks additionally verify IDs across rename/move/reload,
unambiguous external rename reconciliation, pre-upgrade drafts, and interrupted
server/native move replay against actual saved bytes.

See [the coverage guide](e2e-tests.md) for the full suite and its limits. The
[legacy transport diagrams](legacy-sync-flow.md) describe the upstream v2
transport, not the standalone local-notes workflow above.
