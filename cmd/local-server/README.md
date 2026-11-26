# Local notes server

This entrypoint serves one existing notes directory as user 1, without the
Telegram bot. Run from a directory containing `web/`.

Configure these environment variables:

| Variable | Purpose |
| --- | --- |
| `NOTES_DIR` | Existing notes directory, used directly rather than a user subdirectory |
| `APP_URL`, `API_URL` | Browser-facing URL, including scheme and port |
| `HTTP_ADDR` | HTTP listening address; set `0.0.0.0:8080` for remote development/testing |
| `TOKENS_DIR` | Private directory for persistent login tokens |
| `LOG_FILE` | Server log path |

Build with `go build -o /path/to/server ./cmd/local-server`. The server writes a
private `login-url` file in its working directory on startup. The link expires
after ten minutes; existing login cookies survive restarts. For remote access,
use HTTPS through a reverse proxy such as Tailscale Serve.
When `APP_URL` uses HTTPS, opening the local server through another hostname or
IP redirects to that configured URL, preserving the path and sign-in token.

Editing and file operations are disabled until this page verifies access to a
folder on disk. For the server workspace, authentication alone is not enough:
the first successful directory snapshot enables editing. A reload while the
server is unavailable stays read-only and preserves cached notes and drafts.
Once connected, a temporary network interruption can still use the existing
draft recovery mechanism. Rejected authentication locks editing again.
Session checks and sync requests time out after fifteen seconds, including response-body reads,
so a stalled connection releases the save lock and pending drafts can retry.
With the service worker installed, a fully offline reload retains the cached
server-workspace configuration; it never grants editing permission without a
fresh session and directory check.

The access cookie persists across browser sessions and server restarts, so a
new tab normally reconnects without another access link. Clearing browser site
data or revoking the token requires connecting again. Each tab remembers its
own open note. Server tabs share the configured `NOTES_DIR`; different project
subfolders can remain open independently.

Browser-selected folders are a separate, direct-disk mode. A tab keeps its own
folder selection through reloads and restored sessions; opening another folder
in a different tab does not change it. New tabs default to the last selected
browser folder. Browser permission may need to be granted again. These folders
never upload their contents or drafts to the server workspace. Native drafts
are journaled per folder and tab; recovery preserves competing disk edits as
separate notes under `Conflicts/`.

Only visible server tabs keep a live event stream open. Hidden tabs release
that connection and request a fresh snapshot when made visible, avoiding idle
tabs exhausting the browser's per-host connection limit.

Configured workspaces start without sample notes, including when the notes
directory is empty. The browser's temporary mirror is separate from its demo
workspace. Missing browser entries never imply deletion. Deletions require an
explicit action and the last acknowledged server version; old clients are
rejected before sync mutations.

The backend uses [fsnotify](https://github.com/fsnotify/fsnotify) directory
watches throughout the notes tree and pushes change notifications over an
authenticated event stream. Directory watches handle editors that atomically
replace files; new and moved directory trees are registered automatically.
Notifications only request a complete safe snapshot: a watcher event never
instructs a browser or the server to delete a file. Bursts are coalesced and slow
tabs cannot block saves. Reconnects always request a fresh snapshot.

Visible browser tabs also check the complete Markdown tree every two seconds,
and again on focus. The backend repairs watches and sends a fallback notification
every fifteen seconds, covering dropped events, watch limits, and filesystems
without native notification support. Adds, edits, renames and deletions made on
disk appear without reloading. Content versions use SHA-256, so old or unchanged
modification times do not hide changes. An open, clean note updates in place;
a dirty editor keeps its text until it can be saved safely.

Edits and explicit deletions carry the content version the browser last read.
If the disk version has changed, the server preserves browser edits as Markdown
files under `Conflicts/` and cancels the batch's requested deletions. Browser
drafts and pending titles are journaled on each edit. Separate tab journals keep
one tab from overwriting another tab's unsent work; conflicting recovered edits
become separate notes. Pending moves survive reloads while disconnected. A note
uses one editable buffer when opened in both panes. If browser storage is full,
the app warns you to keep the tab open or copy the text somewhere safe. Do not
clear site data while the sync indicator reports pending changes.

Folders can be nested at any depth. Expansion state is stored per full folder
path. Folder creation and cleanup are explicit operations; cleanup only removes
empty directories. Unsupported files, hidden entries and symbolic links are not
Markdown notes and are not removed by folder cleanup. Only `.md` files are
synchronized as notes; rename recovered `.txt` notes to `.md`.

A directory scan or read failure aborts sync rather than returning a partial
list that could look like deletions. If the configured root directory disappears
or is replaced while the server is running, requests fail until the intended
root is restored or the server is deliberately restarted.

Writes are staged beside the note, flushed to disk, and renamed atomically;
changed directory entries are flushed before success is acknowledged. Readers
do not see truncated contents. Version checks reduce conflicts, but unrelated
programs do not participate in a shared filesystem transaction. Power-loss
durability also depends on the operating system, filesystem, and storage hardware.

Historical backups and retention belong to your storage setup, such as a Git
backup workflow or configured Syncthing versioning. Files.md does not keep a
version archive. Browser draft journals and conflict copies protect work in
progress; they are not historical backups. To recover a browser conflict, open
the preserved note under `Conflicts/` and copy the wanted content into a new note.
Use your storage setup to recover older versions or explicitly deleted notes.

`NOTES_BACKUP_DIR` is no longer used and can be removed from existing launch
configuration. Existing backup directories are left untouched. Their files under
`<relative-note-path>/<sha256>` still contain complete previous note contents;
copy a chosen version into the notes directory under a new, unused `.md` filename
to recover it.

Run the regression checks from the repository root:

```sh
go test -race ./...
go vet ./...
npm ci --prefix tests
npm run install:browsers --prefix tests
npm run test:safety --prefix tests
```

The safety tests build a separate server and use temporary directories and
ephemeral ports bound to `0.0.0.0`, accessed through loopback. They cover Chromium
and Firefox with native and forced in-memory storage, empty and populated
workspaces, live external changes, watcher reconnects, stale-version conflicts,
offline reloads, tab crashes, concurrent drafts, edits during requests, pending
titles, split panes, folder moves, immediate archiving, quota errors, and failed
writes. The Chromium native-storage case also runs with a real service worker.
Set `CHROMIUM_BIN` or `FIREFOX_BIN` to use an existing browser executable.
