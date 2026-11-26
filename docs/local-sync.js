// Local-server sync uses complete directory snapshots and SHA-256 versions.
// Browser absence never asks the server to delete a file. Only remove() does.
const LOCAL_DRAFT_KEY = 'notes-drafts-v3:' + API_URL;
const LOCAL_JOURNAL_PREFIX = LOCAL_DRAFT_KEY + ':entry:';
const localDraftJournal = new NoteModel.RecoveryJournal(localStorage, LOCAL_JOURNAL_PREFIX);
const localMirrorID = (() => {
    const key = 'notes-mirror-tab:' + API_URL;
    const fresh = Date.now().toString(36) + '-' + Math.random().toString(36).slice(2);
    try {
        // Reload preserves cached notes for offline reading. A duplicated tab
        // navigates independently and receives a separate browser mirror.
        const reloading = performance.getEntriesByType('navigation')[0]?.type === 'reload';
        const id = reloading && sessionStorage.getItem(key) || fresh;
        sessionStorage.setItem(key, id);
        return id;
    } catch { return fresh; }
})();
const persistedDraftEntries = new Map();
let localDraftStorageFailed = false;
let malformedLegacyDrafts = false;
let localDrafts = readLocalDrafts();

function readLocalDrafts() {
    const drafts = {};
    // Each pending edit has its own record. A second tab cannot overwrite an
    // entire shared draft map and silently erase the first tab's offline work.
    const entries = [];
    const legacy = localStorage.getItem(LOCAL_DRAFT_KEY);
    if (legacy) {
        try { entries.push(...Object.entries(JSON.parse(legacy))); } catch {
            localDraftStorageFailed = true; // Retain malformed data for recovery.
            malformedLegacyDrafts = true;
        }
    }
    for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        if (!key.startsWith(LOCAL_JOURNAL_PREFIX)) continue;
        try {
            const record = JSON.parse(localStorage.getItem(key));
            if (typeof record.path !== 'string' || !record.draft ||
                (!record.draft.deleted && typeof record.draft.content !== 'string')) throw new Error('Invalid draft');
            entries.push([record.path, {...record.draft, journalID: key}]);
            persistedDraftEntries.set(key, localStorage.getItem(key));
        } catch { localDraftStorageFailed = true; }
    }
    for (let [path, draft] of entries) {
        const previous = drafts[path];
        if (previous && (previous.content !== draft.content || previous.deleted !== draft.deleted || previous.editorTitle !== draft.editorTitle)) {
            // Conflicting unsent work from separate tabs is never discarded.
            // A deletion is cancelled when another tab has an unsaved edit.
            if (draft.deleted) continue;
            if (!previous.deleted) {
                path = '/Conflicts/Recovered ' + localMirrorID + '-' + Object.keys(drafts).length + ' ' + toFilename(path);
                // A recovery copy is a distinct note, not another revision of
                // the original identity at a second path.
                draft = {...draft, version: '', noteId: undefined, revision: undefined, editId: undefined};
            }
        }
        drafts[path] = draft;
    }
    return drafts;
}
const LOCAL_DIRECTORY_KEY = 'notes-directories-v3:' + API_URL;
const LOCAL_DIRECTORY_PREFIX = LOCAL_DIRECTORY_KEY + ':entry:';
const persistedDirectoryEntries = new Map();
let legacyDirectoryRecord = localStorage.getItem(LOCAL_DIRECTORY_KEY);
let localDirectoryChanges = readLocalDirectories();

function readLocalDirectories() {
    const changes = {};
    if (legacyDirectoryRecord) {
        try { Object.assign(changes, JSON.parse(legacyDirectoryRecord)); }
        catch { localDraftStorageFailed = true; }
    }
    for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        if (!key.startsWith(LOCAL_DIRECTORY_PREFIX)) continue;
        const value = localStorage.getItem(key);
        try {
            const {path, change} = JSON.parse(value);
            if (typeof path !== 'string' || !['mkdir', 'rmdir'].includes(change?.action) || typeof change.id !== 'string') {
                throw new Error('Invalid pending folder change');
            }
            persistedDirectoryEntries.set(key, value);
            if (!changes[path] || changes[path].id < change.id) changes[path] = {...change, journalID: key};
        } catch { localDraftStorageFailed = true; }
    }
    return changes;
}

let localNotesInitialized = false;
let localSyncTimer = null;
let localSyncFailed = false;
const localBaselineContents = new Map();

function isNotePath(path) { return /\.md$/i.test(path); }

async function matchesLocalBaseline(path, content, baseline = getServerFile(path)) {
    if (!baseline?.version) return false;
    const known = localBaselineContents.get(path);
    if (known?.version === baseline.version) return known.content === content;
    // A fresh browser can compare its persisted content version. If the
    // environment cannot verify it, preserve the local copy conservatively.
    if (!globalThis.crypto?.subtle) return false;
    const bytes = new TextEncoder().encode(content);
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    const version = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
    return version === baseline.version;
}

function persistLocalDrafts() {
    const wasStorageFailure = localDraftStorageFailed;
    try {
        localDraftJournal.replace(Object.entries(localDrafts).map(([path, draft]) => ({
            key: draft.journalID,
            value: key => {
                draft.journalID = key;
                return {path, draft};
            },
        })), persistedDraftEntries);
        if (!malformedLegacyDrafts) localStorage.removeItem(LOCAL_DRAFT_KEY);
        localDraftStorageFailed = false;
        if (wasStorageFailure && !localSyncFailed) localSyncNotice('');
    } catch (error) {
        localDraftStorageFailed = true;
        localSyncNotice('Browser storage is full or unavailable. Keep this tab open until your edits are synced, or copy them somewhere safe.');
        renderSyncStatus('error');
        throw error;
    }
}

function noteTitleMatchesPath(title, path) {
    const filename = ucfirst(fromHeaderToFilename(sanitizeFilename(title)));
    // Use the same normalization as header renaming, including empty titles.
    if (filename === '.md') return toFilename(path).startsWith('Untitled');
    return filename.toLowerCase() === toFilename(path).toLowerCase();
}

function stageLocalDraft(path, content, version, editorTitle = localDrafts[path]?.editorTitle) {
    if (!window.FILES_MD_LOCAL_SERVER || hasSelectedDiskFolder() || !isNotePath(path)) return;
    localDrafts[path] = {
        content,
        ...(editorTitle && !noteTitleMatchesPath(editorTitle, path) ? {editorTitle} : {}),
        version: localDrafts[path]?.version ?? version ?? getServerFile(path)?.version ?? (getServerFile(path) ? 'unknown' : ''),
    };
    Object.assign(localDrafts[path], draftRevisionMetadata(path, localDrafts[path]));
    persistLocalDrafts();
}

function stageLocalDelete(path, version, {moving = false} = {}) {
    if (!window.FILES_MD_LOCAL_SERVER || hasSelectedDiskFolder() || !isNotePath(path)) return;
    localDrafts[path] = {deleted: true, version};
    if (!moving) Object.assign(localDrafts[path], draftRevisionMetadata(path, localDrafts[path]));
    persistLocalDrafts();
}

function stageLocalDirectory(path, action) {
    if (!window.FILES_MD_LOCAL_SERVER || hasSelectedDiskFolder()) return;
    path = '/' + path.split('/').filter(Boolean).join('/');
    if (path === '/') return;
    localDirectoryChanges[path] = {action, id: Date.now() + ':' + Math.random()};
    persistLocalDirectories();
}

function persistLocalDirectories() {
    const retained = new Set();
    for (const [path, change] of Object.entries(localDirectoryChanges)) {
        change.journalID ||= LOCAL_DIRECTORY_PREFIX + localMirrorID + ':' + Math.random().toString(36).slice(2);
        const value = JSON.stringify({path, change});
        localStorage.setItem(change.journalID, value);
        persistedDirectoryEntries.set(change.journalID, value);
        retained.add(change.journalID);
    }
    // Retire only records this tab read, and only if nobody changed them.
    // Other tabs' newly queued directory operations must remain untouched.
    for (const [key, value] of persistedDirectoryEntries) {
        if (retained.has(key)) continue;
        if (localStorage.getItem(key) === value) localStorage.removeItem(key);
        persistedDirectoryEntries.delete(key);
    }
    if (legacyDirectoryRecord !== null && localStorage.getItem(LOCAL_DIRECTORY_KEY) === legacyDirectoryRecord) {
        try {
            JSON.parse(legacyDirectoryRecord);
            localStorage.removeItem(LOCAL_DIRECTORY_KEY);
            legacyDirectoryRecord = null;
        } catch { /* Keep malformed legacy data available for recovery. */ }
    }
}

function localSyncNotice(message) {
    const notice = document.getElementById('connection-notice');
    notice.textContent = message;
    notice.hidden = !message;
    refreshNotesEmptyState();
}

function noteEditorContent(cm) {
    const value = cm.getValue();
    // The editable title is metadata, including while a rename is pending.
    const newline = value.indexOf('\n');
    return value.startsWith('# ') ? (newline < 0 ? '' : value.slice(newline + 1)) : value;
}

function editorsForNote(path) {
    return [window.editor, window.editor2].filter(cm => cm && cm.path === path);
}

function updateNoteEditor(cm, content, version) {
    const next = toHeader(toFilename(cm.path)) + '\n' + content;
    const old = cm.getValue();
    if (old !== next) {
        let start = 0, oldEnd = old.length, newEnd = next.length;
        while (start < Math.min(oldEnd, newEnd) && old[start] === next[start]) start++;
        while (oldEnd > start && newEnd > start && old[oldEnd - 1] === next[newEnd - 1]) { oldEnd--; newEnd--; }
        const scroll = cm.getScrollInfo();
        cm.replaceRange(next.slice(start, newEnd), cm.posFromIndex(start), cm.posFromIndex(oldEnd), 'remote');
        cm.scrollTo(scroll.left, scroll.top);
    }
    cm.noteVersion = version;
    cm.markClean();
}

async function restoreLocalDrafts() {
    restoreServerMoves();
    for (const [path, change] of Object.entries(localDirectoryChanges)) {
        if (change.action === 'mkdir') await createDir(path, {syncDirectory: false});
    }
    for (const [path, draft] of Object.entries(localDrafts)) {
        if (draft.deleted) {
            pendingFileDeletes.set(path, draft.version);
            continue;
        }
        restoreNoteFrame(path, draft);
        await write(path, draft.content, {stageDraft: false});
        addMemFile(path, {isFile: true, path, handle: await getFileHandle(path)});
    }
    for (const {value: move} of getNoteWorkspace().operations.moves()) {
        if (move.kind === 'move' && !move.version && await exists(move.source)) {
            await remove(move.source, {syncDeletion: false});
        }
    }
}

async function syncLocalNotes(forcePath) {
    if (hasSelectedDiskFolder() || !hasLastServerOk()) return;
    return runNoteMutation('sync', () => synchronizeServerNotes(forcePath));
}

async function synchronizeServerNotes(forcePath) {
    if (hasSelectedDiskFolder() || !hasLastServerOk()) return;
    while (isSyncingFiles || isMessingWithCurrentEditor || isSaving || isLoadingLocalFiles) {
        await new Promise(resolve => setTimeout(resolve, 25));
    }
    if (hasSelectedDiskFolder()) return;
    isSyncingFiles = true;
    try {
        const mayWrite = getWorkspaceConnection() === 'server';
        if (!localNotesInitialized) await restoreLocalDrafts();
        let modified = [];
        if (localNotesInitialized && mayWrite) {
            // Refresh native handles too: an external editor may replace a file
            // atomically instead of modifying the inode behind the old handle.
            if (editor.isClean() && editor2.isClean()) files = await loadLocalFiles(await getRootDirHandle());
            ({modified} = await collectModifiedAndDeletedFiles());
        }
        if (mayWrite && forcePath && isNotePath(forcePath) && await exists(forcePath)) {
            const state = await getFileStatus(forcePath);
            if (state.status === 'error') throw new Error('Cannot read ' + forcePath);
            if (state.status === 'new' || state.status === 'modified') modified.push(state);
        }
        for (const note of modified) {
            if (isNotePath(note.path) && !localDrafts[note.path]) stageLocalDraft(note.path, note.content);
        }
        for (const [path, version] of pendingFileDeletes) {
            if (!localDrafts[path]?.deleted) stageLocalDelete(path, version, {moving: pendingFileMoves.has(path)});
        }
        const directoryChanges = mayWrite ? Object.entries(localDirectoryChanges) : [];
        const mkdirs = directoryChanges.filter(([, change]) => change.action === 'mkdir').map(([path]) => path.slice(1));
        const rmdirs = directoryChanges.filter(([, change]) => change.action === 'rmdir').map(([path]) => path.slice(1));
        const writes = [], deletes = [];
        for (const [path, draft] of mayWrite ? Object.entries(localDrafts) : []) {
            const change = {path: path.slice(1), version: String(draft.version || '')};
            if (draft.deleted) deletes.push(change);
            else writes.push({...change, content: draft.content});
        }
        const workspace = getNoteWorkspace();
        const sentFrames = new Map();
        for (const sent of writes) {
            const path = '/' + sent.path;
            const frame = restoreNoteFrame(path, localDrafts[path]);
            sentFrames.set(path, frame);
            workspace.coordinator.saving(frame);
        }
        for (const sent of deletes) {
            const path = '/' + sent.path;
            if (!localDrafts[path]?.noteId) continue; // A move owns its source tombstone.
            const frame = restoreNoteFrame(path, localDrafts[path]);
            sentFrames.set(path, frame);
            workspace.coordinator.saving(frame);
        }
        let snapshot;
        try { snapshot = await workspace.storage.sync({writes, deletes, mkdirs, rmdirs}); }
        catch (error) {
            for (const frame of sentFrames.values()) workspace.coordinator.failed(frame, error);
            if (error.status === 401) {
                setWorkspaceConnection(null);
                localStorage.removeItem(LAST_SERVER_OK_KEY);
                localSyncNotice('Reconnect this browser to your notes server to resume editing. Your pending edits are kept.');
            }
            throw error;
        }
        const conflicts = snapshot.conflicts || {};
        const resolved = new Map();
        for (const sent of writes) {
            const path = '/' + sent.path;
            const copy = conflicts[sent.path];
            const saved = copy ? snapshot.files[copy] : snapshot.files[sent.path];
            if (saved?.content === sent.content && !copy && localDrafts[path] && !localDrafts[path].deleted) {
                // A journal can reach the server before autosave updates the
                // browser mirror. Advance an unchanged mirror before rebasing
                // its version, or its old baseline bytes would look like a new
                // local edit on the next snapshot/reload. Newer edits retain
                // their own journal revision throughout these awaited writes.
                if (await exists(path)) {
                    const mirrored = await read(path);
                    if (mirrored === sent.content || await matchesLocalBaseline(path, mirrored)) {
                        await writeIfContentIsDifferent(path, sent.content, {stageDraft: false});
                    }
                }
                // A newer keystroke made during this request is based on the
                // version we just saved, not the older request baseline.
                localDrafts[path].version = saved.version;
                let baseline = getServerFile(path);
                if (!baseline) {
                    setServerFile(path, sent.content, saved.lastModified);
                    baseline = getServerFile(path);
                    baseline.version = sent.version;
                }
                if (baseline.version === sent.version) {
                    baseline.version = saved.version;
                    localBaselineContents.set(path, {content: sent.content, version: saved.version});
                }
                for (const cm of editorsForNote(path)) {
                    if (String(cm.noteVersion || '') === sent.version) cm.noteVersion = saved.version;
                }
            }
            const frame = sentFrames.get(path);
            const acknowledged = saved?.content === sent.content && workspace.coordinator.acknowledge(frame,
                {version: saved.version, conflict: !!copy});
            const title = localDrafts[path]?.editorTitle;
            const pendingTitle = title && !noteTitleMatchesPath(title, path);
            if (acknowledged && !pendingTitle && !localDrafts[path]?.deleted && localDrafts[path]?.content === sent.content) {
                delete localDrafts[path];
                resolved.set(path, sent.content);
            }
        }
        // A conflict cancels the whole requested deletion batch. Restore the
        // disk copies and require a fresh, deliberate delete action.
        for (const sent of deletes) {
            const path = '/' + sent.path;
            const draft = localDrafts[path];
            // The mirror scan may have removed a pending-delete hint after a
            // reload. The captured durable tombstone is the acknowledgement
            // authority, including when a disk conflict cancels deletion.
            if (String(pendingFileDeletes.get(path) || '') === sent.version ||
                (draft?.deleted && String(draft.version || '') === sent.version)) {
                pendingFileDeletes.delete(path);
                pendingFileMoves.delete(path);
                const frame = sentFrames.get(path);
                const conflict = !!snapshot.files[sent.path];
                const acknowledged = !frame || workspace.coordinator.acknowledge(frame, {version: '', conflict});
                if (acknowledged && draft?.deleted && String(draft.version || '') === sent.version) {
                    delete localDrafts[path];
                    if (frame && !conflict) workspace.registry.deleted(frame.noteId);
                } else if (localDrafts[path] && !snapshot.files[sent.path]) {
                    // The user recreated the note while its deletion request
                    // was in flight. Save that new draft against absence.
                    localDrafts[path].version = '';
                }
            }
        }
        persistLocalDrafts();
        settleServerMoves(snapshot);
        for (const [path, sent] of directoryChanges) {
            if (localDirectoryChanges[path]?.id !== sent.id) continue;
            if (sent.action === 'rmdir' || snapshot.directories.includes(path.slice(1))) delete localDirectoryChanges[path];
        }
        persistLocalDirectories();
        await applyNotesSnapshot(snapshot, resolved);
        workspace.registry.reconcile(Object.values(snapshot.files).map(note => ({path: '/' + note.path, version: note.version})),
            workspace.coordinator.pendingNoteIds());
        server.initialized = true;
        localNotesInitialized = true;
        setWorkspaceConnection('server');
        saveServerFiles();
        lastSyncOkAt = Date.now();
        renderSyncStatus(Object.keys(localDrafts).length || Object.keys(localDirectoryChanges).length ||
            [window.editor, window.editor2].some(cm => cm?.path && !cm.isClean()) ? 'edits' : 'ok');
        if ((!mayWrite || localSyncFailed) && !localDraftStorageFailed) localSyncNotice('');
        localSyncFailed = false;
        if (Object.keys(conflicts).length) {
            const copies = Object.values(conflicts).filter(Boolean);
            localSyncNotice(copies.length
                ? 'A note changed on disk. Your edits were saved in Conflicts; both versions are kept.'
                : 'A note changed on disk. Its deletion was cancelled and the disk copy restored.');
            renderSidebar('/Conflicts');
        }
    } catch (error) {
        localSyncFailed = true;
        if (!localDraftStorageFailed) localSyncNotice(canModifyWorkspace()
            ? 'Sync is unavailable. Pending edits are kept in this browser; reconnect to save them to your notes folder.'
            : 'Connect this browser to your notes folder to enable editing. Any pending edits are kept in this browser.');
        renderSyncStatus('error');
        logError('Local notes sync:', error.message);
        throw error;
    } finally {
        isSyncingFiles = false;
    }
}

async function applyNotesSnapshot(snapshot, resolved) {
    const changed = [];
    for (const dir of snapshot.directories) {
        if (localDirectoryChanges['/' + dir]?.action === 'rmdir') continue;
        let handle = await getRootDirHandle();
        let entries = files;
        for (const part of dir.split('/')) {
            handle = await handle.getDirectoryHandle(part, {create: true});
            entries = entries[part + '/'] ||= {};
        }
    }
    for (const note of Object.values(snapshot.files)) {
        const path = '/' + note.path;
        const baseline = getServerFile(path);
        const local = await exists(path) ? await read(path) : undefined;
        const open = editorsForNote(path);
        const dirtyEditor = open.some(cm => !cm.isClean());
        const changedLocally = local !== undefined && local !== note.content &&
            (baseline ? !await matchesLocalBaseline(path, local, baseline) : local !== '') && resolved.get(path) !== local;
        if (dirtyEditor || changedLocally || localDrafts[path]) {
            if (changedLocally && !localDrafts[path]) stageLocalDraft(path, local, baseline?.version || 'unknown');
            if (!baseline) {
                // A first, read-only snapshot still establishes that the source
                // exists on the server. Keep the draft's original version for
                // write/delete preconditions; observing disk must not rebase it.
                setServerFile(path, note.content, note.lastModified);
                getServerFile(path).version = note.version;
                localBaselineContents.set(path, {content: note.content, version: note.version});
            }
            continue;
        }
        {
            const lastClientModified = await writeIfContentIsDifferent(path, note.content, {stageDraft: false});
            addMemFile(path, {isFile: true, path, handle: await getFileHandle(path), lastModified: note.lastModified, lastClientModified});
            setServerFile(path, note.content, note.lastModified, lastClientModified);
            getServerFile(path).version = note.version;
            localBaselineContents.set(path, {content: note.content, version: note.version});
            for (const cm of open) {
                if (!cm.isClean()) continue; // typing during the awaited file write
                updateNoteEditor(cm, note.content, note.version);
            }
            if (baseline?.version !== note.version) changed.push(path);
        }
    }
    const known = [];
    walk(server.files, (path, isFile) => { if (isFile && isNotePath(path)) known.push(path); });
    for (const path of known) {
        if (snapshot.files[path.slice(1)] || localDrafts[path]) continue;
        const baseline = getServerFile(path);
        const open = editorsForNote(path);
        if (open.some(cm => !cm.isClean())) continue;
        if (await exists(path)) {
            const content = await read(path);
            if (!await matchesLocalBaseline(path, content, baseline) && resolved.get(path) !== content) {
                stageLocalDraft(path, content, baseline.version || 'unknown');
                continue;
            }
            // Typing can happen during the awaited read/hash or removal. Never
            // close that buffer, and restore its mirror if removal already ran.
            if (localDrafts[path] || editorsForNote(path).some(cm => !cm.isClean())) continue;
            await remove(path, {syncDeletion: false});
            const pending = localDrafts[path];
            if (pending && !pending.deleted) {
                await write(path, pending.content, {stageDraft: false});
                addMemFile(path, {isFile: true, path, handle: await getFileHandle(path)});
            }
        }
        if (localDrafts[path] || editorsForNote(path).some(cm => !cm.isClean())) continue;
        removeServerFile(path);
        localBaselineContents.delete(path);
        for (const cm of open) {
            cm.path = undefined;
            cm.setValue('');
            cm.markClean();
            cm.setOption('readOnly', true);
            if (cm === window.editor2) hideEditor2();
        }
        changed.push(path);
    }
    // Remove only directories previously mirrored from this server, and only
    // when empty. Unsent files must never be removed by recursive cleanup.
    for (const dir of (server.directories || []).filter(dir => !snapshot.directories.includes(dir)).sort((a, b) => b.length - a.length)) {
        if (localDirectoryChanges['/' + dir]?.action === 'mkdir') continue;
        const parts = dir.split('/');
        const name = parts.pop();
        try {
            let parent = await getRootDirHandle();
            for (const part of parts) parent = await parent.getDirectoryHandle(part);
            await parent.removeEntry(name);
            removeMemDir('/' + dir + '/');
        } catch (error) {
            if (error.name !== 'NotFoundError' && error.name !== 'InvalidModificationError') throw error;
        }
    }
    server.directories = snapshot.directories;
    await renderSidebar('', changed);
    if (!window.editor?.path) {
        document.getElementById('notes-empty').hidden = false;
        document.getElementById('editor-container').style.display = 'none';
        refreshNotesEmptyState();
    }
}

function startLocalNotesSync() {
    if (!window.FILES_MD_LOCAL_SERVER || hasSelectedDiskFolder() || localSyncTimer) return;
    watchLocalNotes().catch(() => {});
    localSyncTimer = setInterval(() => {
        if (document.visibilityState === 'visible' && !isSyncingFiles && !getNoteWorkspace().coordinator.pending) {
            syncLocalNotes().catch(() => {});
        }
    }, 2000);
}

let localWatchController;
let localWatchConnected = false;
async function watchLocalNotes() {
    while (!hasSelectedDiskFolder()) {
        // Hidden tabs catch up with a complete snapshot on return. Keeping one
        // permanent HTTP stream per background tab can exhaust browser host
        // connection limits and prevent foreground saves from reaching disk.
        if (document.visibilityState !== 'visible' || getWorkspaceConnection() !== 'server') {
            await new Promise(resolve => {
                const ready = () => {
                    if (!hasSelectedDiskFolder() &&
                        (document.visibilityState !== 'visible' || getWorkspaceConnection() !== 'server')) return;
                    document.removeEventListener('visibilitychange', ready);
                    window.removeEventListener('workspaceconnectionchange', ready);
                    resolve();
                };
                document.addEventListener('visibilitychange', ready);
                window.addEventListener('workspaceconnectionchange', ready);
                ready();
            });
            continue;
        }
        localWatchController = new AbortController();
        try {
            const response = await fetch(`${API_URL}/notes/events`, {
                credentials: 'include', headers: {'X-FilesMD-Sync': '3'},
                cache: 'no-store', signal: localWatchController.signal,
            });
            if (!response.ok || !response.body) throw new Error('Watcher unavailable');
            localWatchConnected = true;
            const reader = response.body.getReader();
            const decoder = new TextDecoder();
            let pending = '';
            try {
                while (true) {
                    const {value, done} = await reader.read();
                    if (done) break;
                    pending = (pending + decoder.decode(value, {stream: true})).replace(/\r\n/g, '\n');
                    let end;
                    while ((end = pending.indexOf('\n\n')) !== -1) {
                        const event = pending.slice(0, end);
                        pending = pending.slice(end + 2);
                        if (/^event: ?change$/m.test(event) && !isSyncingFiles && !getNoteWorkspace().coordinator.pending) syncLocalNotes().catch(() => {});
                    }
                }
            } finally { reader.releaseLock(); }
        } catch { /* polling remains available during reconnect */ }
        finally { localWatchConnected = false; }
        await new Promise(resolve => setTimeout(resolve, 2000));
    }
}

window.addEventListener('workspaceconnectionchange', () => {
    if (getWorkspaceConnection() !== 'server') localWatchController?.abort();
});

window.addEventListener('storage', event => {
    // Other tabs can emit events after this script loads but before app.js has
    // initialized workspace helpers. Startup will read the latest shared state.
    if (!window.FILES_MD_LOCAL_SERVER || typeof hasSelectedDiskFolder !== 'function' ||
        hasSelectedDiskFolder() || event.key !== LAST_SERVER_OK_KEY) return;
    if (event.newValue === null) {
        setWorkspaceConnection(null);
        localSyncNotice('Connect this browser to your notes folder to enable editing. Any pending edits are kept in this browser.');
    } else if (localSyncTimer && getWorkspaceConnection() !== 'server') {
        // Another tab completed authentication. This tab still verifies the
        // server with its own read-only snapshot before enabling mutations.
        syncLocalNotes().catch(() => {});
    }
});

document.addEventListener('visibilitychange', () => {
    if (!window.FILES_MD_LOCAL_SERVER || typeof hasSelectedDiskFolder !== 'function' || hasSelectedDiskFolder()) return;
    if (document.visibilityState !== 'visible') localWatchController?.abort();
    else if (localSyncTimer) syncLocalNotes().catch(() => {});
});

window.addEventListener('beforeunload', event => {
    if (!window.FILES_MD_LOCAL_SERVER || typeof hasSelectedDiskFolder !== 'function' || hasSelectedDiskFolder()) return;
    for (const cm of [window.editor, window.editor2]) {
        if (cm?.path && !cm.isClean()) {
            try { stageLocalDraft(cm.path, noteEditorContent(cm), cm.noteVersion, cm.getLine(0)); } catch {}
        }
    }
    if (localDraftStorageFailed) {
        event.preventDefault();
        event.returnValue = '';
    }
});
