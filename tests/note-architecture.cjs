const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const {pauseBackgroundSync: pause} = require('./workspace-state.cjs');

async function ready(page) {
    await page.waitForFunction(() => canModifyWorkspace() && !isMessingWithCurrentEditor &&
        (hasSelectedDiskFolder() ? !!currentEditor?.path : !!localSyncTimer));
}

async function verifySecondPaneDeletion(page) {
    const saved = await page.evaluate(async () => {
        await write('/Pane kept.md', 'Original first pane');
        await write('/archive/Pane deleted.md', 'Delete from second pane');
        files = await loadLocalFiles(await getRootDirHandle());
        if (!hasSelectedDiskFolder()) await syncLocalNotes();
        await openFile('/Pane kept.md');
        await openFile('/archive/Pane deleted.md', true, 'editor2-textarea');
        editor.setValue('# Pane kept\nUnsaved first pane survives');
        currentEditor = editor2;
        const originalConfirm = window.confirm;
        window.confirm = () => true;
        try { await removeCurrentFile(); } finally { window.confirm = originalConfirm; }
        const firstPane = editor.getValue();
        currentEditor = editor;
        await syncCurrentFile();
        if (!hasSelectedDiskFolder()) await syncLocalNotes();
        return {firstPane, content: await read('/Pane kept.md'), deleted: !await exists('/archive/Pane deleted.md')};
    });
    assert.equal(saved.firstPane, '# Pane kept\nUnsaved first pane survives');
    assert.equal(saved.content, 'Unsaved first pane survives');
    assert.equal(saved.deleted, true);
}

async function verifyStableNoteIdentity(page, notes) {
    await pause(page);
    const id = await page.evaluate(async () => {
        await write('/Identity original.md', 'Identity survives every path');
        await syncLocalNotes();
        await openFile('/Identity original.md');
        const id = currentEditor.noteId;
        currentEditor.replaceRange('Identity renamed', {line: 0, ch: 2}, {line: 0, ch: currentEditor.getLine(0).length});
        await syncCurrentFile();
        await syncLocalNotes();
        if (currentEditor.noteId !== id) throw new Error('Header rename changed note identity');
        await moveFile('/Identity renamed.md', '/Identity moved.md');
        await syncLocalNotes();
        if (currentEditor.noteId !== id) throw new Error('Move changed note identity');
        return id;
    });
    await page.reload();
    await ready(page);
    await pause(page);
    await page.evaluate(() => openFile('/Identity moved.md'));
    assert.equal(await page.evaluate(() => currentEditor.noteId), id);
    await page.evaluate(async () => { await syncCurrentFile(); await syncLocalNotes(); });
    await fs.rename(path.join(notes, 'Identity moved.md'), path.join(notes, 'Identity external.md'));
    await page.evaluate(async () => { await syncLocalNotes(); await openFile('/Identity external.md'); });
    assert.equal(await page.evaluate(() => currentEditor.noteId), id, 'An unambiguous external rename retains identity');
    const recreated = await page.evaluate(async () => {
        const oldId = currentEditor.noteId;
        await openNotesHome();
        await remove('/Identity external.md');
        await syncLocalNotes();
        const deleted = getNoteWorkspace().registry.get(oldId).deleted;
        const pending = getNoteWorkspace().coordinator.pendingNoteIds().has(oldId);
        await write('/Identity external.md', 'A new note at a deleted path');
        await syncLocalNotes();
        await openFile('/Identity external.md');
        return {deleted, pending, id: currentEditor.noteId};
    });
    assert.equal(recreated.deleted, true, 'Confirmed deletion retires its identity');
    assert.equal(recreated.pending, false, 'Confirmed deletion retires its revision');
    assert.notEqual(recreated.id, id, 'A recreated path is a new note');
    await verifySecondPaneDeletion(page);
    await page.reload();
    await ready(page);
}

async function verifyMoveIntentRecovery(page, notes) {
    await pause(page);
    const id = await page.evaluate(async () => {
        await write('/Interrupted move.md', 'Recover the complete move');
        await syncLocalNotes();
        await openFile('/Interrupted move.md');
        await beginNoteMove('/Interrupted move.md', '/Recovered move.md', noteEditorContent(currentEditor), currentEditor);
        return currentEditor.noteId;
    });
    // Only the durable intent exists: no destination write or source removal.
    await page.reload();
    await ready(page);
    await pause(page);
    await page.evaluate(async () => { await syncLocalNotes(); await syncLocalNotes(); await openFile('/Recovered move.md'); });
    assert.equal(await fs.readFile(path.join(notes, 'Recovered move.md'), 'utf8'), 'Recover the complete move');
    await assert.rejects(fs.stat(path.join(notes, 'Interrupted move.md')), {code: 'ENOENT'});
    assert.equal(await page.evaluate(() => currentEditor.noteId), id);
    assert.equal(await page.evaluate(() => getNoteWorkspace().operations.entries().length), 0);
    // A failed move can be replayed after the source was subsequently saved.
    // Its stale deletion must be cancelled once, without blocking other notes.
    await page.evaluate(async () => {
        await write('/Failed move.md', 'Before failed move');
        await syncLocalNotes();
        await beginNoteMove('/Failed move.md', '/Failed destination.md', 'Recovered destination');
        await write('/Failed move.md', 'Saved after move failed');
        await syncLocalNotes();
    });
    await page.reload();
    await ready(page);
    await pause(page);
    await page.evaluate(async () => {
        await syncLocalNotes();
        await syncLocalNotes();
        await write('/After failed move.md', 'Unrelated saves still work');
        await syncLocalNotes();
    });
    assert.equal(await fs.readFile(path.join(notes, 'Failed move.md'), 'utf8'), 'Saved after move failed');
    assert.equal(await fs.readFile(path.join(notes, 'Failed destination.md'), 'utf8'), 'Recovered destination');
    assert.equal(await fs.readFile(path.join(notes, 'After failed move.md'), 'utf8'), 'Unrelated saves still work');
    assert.equal(await page.evaluate(() => localDrafts['/Failed move.md']), undefined);
    // Simulate an existing v3 journal written by a previous application version.
    await page.evaluate(() => {
        localStorage.setItem(LOCAL_JOURNAL_PREFIX + 'legacy-architecture-test', JSON.stringify({
            path: '/Legacy recovery.md', draft: {content: 'Pre-upgrade draft survives', version: ''},
        }));
    });
    await page.reload();
    await ready(page);
    await page.evaluate(async () => { await syncLocalNotes(); await syncLocalNotes(); });
    assert.equal(await fs.readFile(path.join(notes, 'Legacy recovery.md'), 'utf8'), 'Pre-upgrade draft survives');
}

async function verifyNativeMoveIntentRecovery(page) {
    await pause(page);
    const revision = await page.evaluate(async () => {
        await write('/Native revision.md', 'Before browser restart');
        files = await loadLocalFiles(await getRootDirHandle());
        await openFile('/Native revision.md');
        currentEditor.setValue('# Native revision\nPending across browser restart');
        return getNoteWorkspace().coordinator.notes.get(currentEditor.noteId).frame;
    });
    await page.reload();
    await ready(page);
    await pause(page);
    await page.evaluate(() => openFile('/Native revision.md'));
    const restoredRevision = await page.evaluate(() => getNoteWorkspace().coordinator.notes.get(currentEditor.noteId).frame);
    assert.equal(restoredRevision.editId, revision.editId, 'Native reload retains the pending revision identity');
    assert.equal(restoredRevision.revision, revision.revision);
    const interleavedDraft = await page.evaluate(async () => {
        await write('/Journal interleaving.md', 'Before adoption');
        files = await loadLocalFiles(await getRootDirHandle());
        await openFile('/Journal interleaving.md');
        currentEditor.setValue('# Journal interleaving\nAdopted revision');
        const adopted = nativeDraftEntries(currentEditor.path)[0];
        const originalRemove = Storage.prototype.removeItem;
        let injected = false;
        Storage.prototype.removeItem = function (key) {
            // Simulate another renderer typing after the recovery tab checked
            // the old value but before its removeItem reaches storage.
            if (key === adopted.key && !injected) {
                injected = true;
                currentEditor.setValue('# Journal interleaving\nNewer revision during retirement');
            }
            return originalRemove.call(this, key);
        };
        try { retireNativeDraft(adopted); }
        finally { Storage.prototype.removeItem = originalRemove; }
        const retained = nativeDraftEntries(currentEditor.path).map(entry => entry.draft.content);
        await syncCurrentFile();
        return {injected, retained, saved: await read('/Journal interleaving.md')};
    });
    assert.equal(interleavedDraft.injected, true);
    assert.ok(interleavedDraft.retained.includes('Newer revision during retirement'));
    assert.equal(interleavedDraft.saved, 'Newer revision during retirement');
    const id = await page.evaluate(async () => {
        await write('/Native interrupted.md', 'Native interrupted move');
        files = await loadLocalFiles(await getRootDirHandle());
        await openFile('/Native interrupted.md');
        const move = await beginNoteMove('/Native interrupted.md', '/Native recovered.md', noteEditorContent(currentEditor), currentEditor);
        await write('/Native recovered.md', 'Native interrupted move', {stageDraft: false});
        move.workspace.operations.advance(move.intent, 'destination-saved');
        return currentEditor.noteId;
    });
    await page.reload();
    await ready(page);
    await page.evaluate(() => openFile('/Native recovered.md'));
    assert.equal(await page.evaluate(() => currentEditor.noteId), id);
    assert.equal(await page.evaluate(() => read('/Native recovered.md')), 'Native interrupted move');
    assert.equal(await page.evaluate(() => exists('/Native interrupted.md')), false);
    assert.equal(await page.evaluate(() => getNoteWorkspace().operations.entries().length), 0);
    const recreated = await page.evaluate(async () => {
        await moveFile('/Native recovered.md', '/archive/Native recovered.md');
        if (getNoteWorkspace().coordinator.pendingNoteIds().has(currentEditor.noteId)) {
            throw new Error('Completed native move left its revision pending');
        }
        const originalConfirm = window.confirm;
        window.confirm = () => true;
        try { await removeCurrentFile(); } finally { window.confirm = originalConfirm; }
        const deleted = getNoteWorkspace().registry.get('note:/Native interrupted.md').deleted;
        if (getNoteWorkspace().coordinator.pendingNoteIds().has('note:/Native interrupted.md')) {
            throw new Error('Completed native deletion left its revision pending');
        }
        await write('/archive/Native recovered.md', 'New native note');
        files = await loadLocalFiles(await getRootDirHandle());
        await openFile('/archive/Native recovered.md');
        return {deleted, id: currentEditor.noteId};
    });
    assert.equal(recreated.deleted, true);
    assert.notEqual(recreated.id, id);
    await verifySecondPaneDeletion(page);
}

module.exports = {verifyStableNoteIdentity, verifyMoveIntentRecovery, verifyNativeMoveIntentRecovery};
