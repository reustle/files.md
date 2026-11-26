// Native folders use their own draft journal. It never shares paths or writes
// with the server workspace, and each tab owns independent recovery records.
const NATIVE_DRAFT_PREFIX = 'native-note-drafts-v1:';

function nativeDraftJournal() {
    const prefix = nativeDraftPrefix();
    return prefix ? new NoteModel.RecoveryJournal(localStorage, prefix) : null;
}

function nativeDraftPrefix() {
    const workspace = selectedDiskWorkspaceID();
    return workspace ? NATIVE_DRAFT_PREFIX + workspace + ':' : null;
}

function nativeDraftEntries(path) {
    const prefix = nativeDraftPrefix();
    if (!prefix) return [];
    const entries = [];
    for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        if (!key || !key.startsWith(prefix)) continue;
        const value = localStorage.getItem(key);
        try {
            let draft = JSON.parse(value);
            if (typeof draft.content !== 'string') continue;
            if (draft.path !== path && draft.noteId && getNoteWorkspace().registry.get(draft.noteId)?.path === path) {
                // Identity follows a move even when a different tab still owns
                // an older journal entry. Keep its exact raw value for CAS.
                const title = draft.editorTitle && noteTitleMatchesPath(draft.editorTitle, draft.path)
                    ? toHeader(toFilename(path)) : draft.editorTitle;
                draft = {...draft, path, editorTitle: title};
            }
            if (draft.path === path) entries.push({key, value, draft});
        } catch {
            // Keep unreadable records for recovery rather than discarding them.
        }
    }
    return entries.sort((a, b) =>
        Number(b.draft.tab === localMirrorID) - Number(a.draft.tab === localMirrorID) ||
        (b.draft.updatedAt || 0) - (a.draft.updatedAt || 0));
}

function stageNativeDraft(cm) {
    const prefix = nativeDraftPrefix();
    if (!prefix || !canModifyWorkspace() || !cm?.path) return;
    const draft = {
        path: cm.path,
        content: noteEditorContent(cm),
        editorTitle: cm.getLine(0),
        baseContent: cm.nativeBaselineContent,
        tab: localMirrorID,
        updatedAt: Date.now(),
    };
    try {
        Object.assign(draft, draftRevisionMetadata(cm.path, {...draft, version: cm.noteVersion}, cm));
        // Published records are immutable. Another tab retiring an adopted
        // revision can never remove this tab's newer keystroke, even if the
        // storage comparison and removal interleave across renderer processes.
        const record = nativeDraftJournal().put(draft);
        for (const entry of nativeDraftEntries(cm.path)) {
            if (entry.key !== record.key && entry.draft.tab === localMirrorID &&
                (!entry.draft.noteId || entry.draft.noteId === draft.noteId)) retireNativeDraft(entry);
        }
    } catch (error) {
        localSyncNotice('Browser recovery storage is unavailable. Keep this tab open until the note is saved to its folder.');
        throw error;
    }
}

function retireNativeDraft(entry) {
    return nativeDraftJournal()?.retire({key: entry.key, raw: entry.value});
}

async function recoverNativeDraft(path, diskContent) {
    if (!nativeDraftPrefix()) return null;
    const candidates = [];
    const recoveredPaths = [];
    for (const entry of nativeDraftEntries(path)) {
        const draft = entry.draft;
        const pendingTitle = draft.editorTitle && !noteTitleMatchesPath(draft.editorTitle, path);
        if (draft.content === diskContent && !pendingTitle) {
            retireNativeDraft(entry);
            continue;
        }
        if (draft.baseContent !== diskContent && draft.content !== diskContent) {
            requireWritableWorkspace();
            const recoveredContent = pendingTitle ? draft.editorTitle + '\n' + draft.content : draft.content;
            const result = await getNoteWorkspace().storage.preserveConflict({path, content: recoveredContent});
            const recoveredPath = result.recoveryPath;
            addMemFile(recoveredPath, {
                isFile: true, path: recoveredPath,
                handle: await getFileHandle(recoveredPath),
            });
            recoveredPaths.push(recoveredPath);
            retireNativeDraft(entry);
            localSyncNotice('The note also changed on disk. Your unsaved edit is preserved in ' + recoveredPath.slice(1));
            continue;
        }
        candidates.push(draft);
    }
    if (recoveredPaths.length) await renderSidebar('', recoveredPaths);
    return candidates[0] || null;
}

function acknowledgeNativeDraft(path, content, editorTitle = toHeader(toFilename(path)), frame) {
    for (const entry of nativeDraftEntries(path)) {
        if (entry.draft.content === content && entry.draft.editorTitle === editorTitle &&
            (!frame || !entry.draft.editId || entry.draft.editId === frame.editId)) retireNativeDraft(entry);
    }
}

window.addEventListener('beforeunload', () => {
    for (const cm of [window.editor, window.editor2]) {
        if (cm?.path && !cm.isClean()) {
            try { stageNativeDraft(cm); } catch {}
        }
    }
});
