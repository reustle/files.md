// Browser composition root: connects the pure note model to existing editor,
// directory handles, and UI. The model/storage modules never import this file.
const noteWorkspaces = new Map();

function noteWorkspaceKey() {
    return hasSelectedDiskFolder() ? 'native:' + selectedDiskWorkspaceID() : 'server:' + API_URL;
}

function getNoteWorkspace() {
    const key = noteWorkspaceKey();
    if (noteWorkspaces.has(key)) return noteWorkspaces.get(key);
    const native = hasSelectedDiskFolder();
    const namespace = encodeURIComponent(key) + ':';
    const workspace = {
        key, native,
        registry: new NoteModel.NoteRegistry(localStorage, 'note-identities-v1:' + namespace),
        operations: new NoteModel.RecoveryJournal(localStorage, 'note-operations-v1:' + namespace),
        coordinator: new NoteCoordination.WorkspaceCoordinator(),
    };
    workspace.storage = native ? new NoteStorage.NativeNoteStorage({
        read: async path => {
            try { return await read(path); }
            catch (error) { if (error.name === 'NotFoundError') return undefined; throw error; }
        },
        write: (path, content) => write(path, content, {stageDraft: false}),
        remove: path => remove(path, {syncDeletion: false, keepDrafts: true}),
    }) : new NoteStorage.ServerNoteStorage({
        request: (changes, signal) => fetch(`${API_URL}/notes/sync`, {
            method: 'POST', credentials: 'include', signal,
            headers: {'Content-Type': 'application/json', 'X-FilesMD-Sync': '3'},
            body: JSON.stringify(changes),
        }),
    });
    noteWorkspaces.set(key, workspace);
    return workspace;
}

function bindNoteEditor(cm) {
    if (!cm?.path) return;
    const workspace = getNoteWorkspace();
    const draft = workspace.native ? nativeDraftEntries(cm.path)[0]?.draft : localDrafts[cm.path];
    cm.noteId = workspace.registry.identify(cm.path, draft?.noteId);
    cm.noteWorkspace = workspace.key;
    if (workspace.native && draft) restoreNoteFrame(cm.path, {...draft, version: cm.noteVersion});
}

function noteDraftFrame(path, draft, cm) {
    const workspace = getNoteWorkspace();
    cm ||= [window.editor, window.editor2].find(editor => editor?.path === path && editor.noteWorkspace === workspace.key);
    const moving = workspace.operations.moves().find(entry => entry.value.destination === path);
    const noteId = workspace.registry.identify(path, draft.noteId || cm?.noteId || moving?.value.noteId);
    if (cm) { cm.noteId = noteId; cm.noteWorkspace = workspace.key; }
    return workspace.coordinator.edit({noteId, path, content: draft.content, title: draft.editorTitle,
        version: draft.version ?? cm?.noteVersion ?? '', deleted: !!draft.deleted});
}

function restoreNoteFrame(path, draft) {
    const workspace = getNoteWorkspace();
    const noteId = workspace.registry.identify(path, draft.noteId);
    const frame = workspace.coordinator.restore({noteId, path, content: draft.content, title: draft.editorTitle,
        version: draft.version || '', deleted: !!draft.deleted, revision: draft.revision, editId: draft.editId});
    Object.assign(draft, {noteId, revision: frame.revision, editId: frame.editId});
    return frame;
}

function draftRevisionMetadata(path, draft, cm) {
    const frame = noteDraftFrame(path, draft, cm);
    return {noteId: frame.noteId, revision: frame.revision, editId: frame.editId};
}

async function runNoteMutation(kind, work, {token, workspace = getNoteWorkspace()} = {}) {
    return workspace.coordinator.run(kind, async transaction => {
        const execute = () => {
            if (getNoteWorkspace() !== workspace) return; // A queued save cannot cross a folder switch.
            return work(transaction);
        };
        // Always acquire locks in this order: tab queue, then shared native
        // workspace lock. Nested work carries an explicit transaction token.
        if (workspace.native && !token && navigator.locks) {
            return navigator.locks.request('files-md-native:' + workspace.key.slice('native:'.length), execute);
        }
        return execute();
    }, token);
}

async function beginNoteMove(source, destination, content, cm) {
    const workspace = getNoteWorkspace();
    const version = workspace.native ? cm?.noteVersion ?? (await workspace.storage.read(source))?.version ?? ''
        : localDrafts[source]?.version ?? getServerFile(source)?.version ?? '';
    const frame = noteDraftFrame(source, {content, editorTitle: cm?.getLine(0), version}, cm);
    const title = frame.title && noteTitleMatchesPath(frame.title, source) ? toHeader(toFilename(destination)) : frame.title;
    const intent = workspace.operations.beginMove({...frame, title}, destination);
    return {workspace, intent, frame};
}

function updateNoteMove(move, content, editorTitle) {
    move.intent = move.workspace.operations.put({...move.intent.value, content, editorTitle}, move.intent.key);
}

function finishNoteMove(move) {
    const {workspace, frame} = move;
    workspace.registry.moved(frame.noteId, move.intent.value.destination);
    move.intent = workspace.operations.advance(move.intent, 'mirrored');
    if (workspace.native) workspace.operations.retire(move.intent);
}

function cancelNoteMove(move) {
    if (move) move.workspace.operations.retire(move.intent);
}

async function commitNativeMove(move) {
    const result = await move.workspace.storage.move({...move.frame, content: move.intent.value.content},
        move.intent.value.destination, {
            destinationSaved: async () => { move.intent = move.workspace.operations.advance(move.intent, 'destination-saved'); },
        });
    if (result.conflict) {
        cancelNoteMove(move);
        throw new Error('The note changed on disk. Both versions are kept; review ' + result.recoveryPath);
    }
    move.workspace.coordinator.acknowledge(move.frame, result);
    return result;
}

function restoreServerMoves() {
    const workspace = getNoteWorkspace();
    for (const entry of workspace.operations.moves()) {
        const move = entry.value;
        if (move.kind !== 'move') continue;
        // A move is a durable destination write plus an explicit versioned
        // source deletion. Replaying the same batch is safe after a lost reply.
        if (!localDrafts[move.destination]) {
            const pending = localDrafts[move.source];
            const content = move.phase === 'prepared' && pending && !pending.deleted ? pending.content : move.content;
            const title = move.phase === 'prepared' && pending?.editorTitle || move.editorTitle;
            localDrafts[move.destination] = {content, version: '', noteId: move.noteId,
                ...(title && !noteTitleMatchesPath(title, move.destination) ? {editorTitle: title} : {})};
        }
        if (move.version) {
            localDrafts[move.source] = {deleted: true, version: move.version};
            pendingFileDeletes.set(move.source, move.version);
            recordFileMove(move.source, move.destination);
        } else delete localDrafts[move.source];
        workspace.registry.moved(move.noteId, move.destination);
    }
    persistLocalDrafts();
}

function settleServerMoves(snapshot) {
    const workspace = getNoteWorkspace();
    for (const entry of workspace.operations.moves()) {
        const move = entry.value;
        if (move.kind !== 'move') continue;
        const conflict = Object.hasOwn(snapshot.conflicts || {}, move.source.slice(1)) ||
            Object.hasOwn(snapshot.conflicts || {}, move.destination.slice(1));
        if (conflict || (!snapshot.files[move.source.slice(1)] && snapshot.files[move.destination.slice(1)] && !localDrafts[move.destination])) {
            workspace.operations.retire(entry);
        }
    }
}

async function recoverNativeMoves() {
    const workspace = getNoteWorkspace();
    if (!workspace.native) return;
    return runNoteMutation('recover', async () => {
        for (let entry of workspace.operations.moves()) {
            const move = entry.value;
            if (move.kind !== 'move') continue;
            const result = await workspace.storage.move({noteId: move.noteId, path: move.source,
                content: move.content, version: move.version}, move.destination, {
                destinationSaved: async () => { entry = workspace.operations.advance(entry, 'destination-saved'); },
            });
            if (!result.conflict) workspace.registry.moved(move.noteId, move.destination);
            else localSyncNotice('An interrupted move met a disk change. Both versions are kept; review ' + (result.recoveryPath || move.source));
            workspace.operations.retire(entry);
        }
    }, {workspace});
}
