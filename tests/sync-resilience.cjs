const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const {pauseBackgroundSync, resumeBackgroundSync} = require('./workspace-state.cjs');

async function savedContents(notes) {
    const contents = [];
    for (const entry of await fs.readdir(notes, {withFileTypes: true})) {
        const filename = path.join(notes, entry.name);
        if (entry.isDirectory()) contents.push(...await savedContents(filename));
        else if (entry.name.endsWith('.md')) contents.push(await fs.readFile(filename, 'utf8'));
    }
    return contents;
}

async function verifyTypingDuringSave(page, notes) {
    await pauseBackgroundSync(page);
    const native = await page.evaluate(() => hasSelectedDiskFolder());
    for (const boundary of native ? ['getFileHandle', 'remove', 'read', 'recovery'] : ['getFileHandle', 'remove']) {
        const source = '/Typing source ' + boundary + '.md';
        const destination = ['getFileHandle', 'remove'].includes(boundary) ? '/Typing renamed ' + boundary + '.md' : source;
        const latest = 'Pending text typed during ' + boundary;
        await page.evaluate(async ({source, destination, boundary, native}) => {
            await write(source, 'Before typing');
            if (native) files = await loadLocalFiles(await getRootDirHandle());
            else await syncLocalNotes();
            await openFile(source);
            currentEditor.setValue(toHeader(toFilename(destination)) + '\nPending text');
            currentEditor.setCursor({line: 1, ch: 'Pending text'.length});
            currentEditor.focus();
            if (boundary === 'recovery') await write(source, 'External edit', {stageDraft: false});
            const name = boundary === 'recovery' ? 'write' : boundary;
            const original = window[name];
            let release;
            const gate = new Promise(resolve => { release = resolve; });
            const control = window.typingSaveControl = {arrived: false, done: false, release, name, original};
            window[name] = async (...args) => {
                const matches = boundary === 'recovery' ? args[0].startsWith('/Conflicts/') :
                    args[0] === (boundary === 'getFileHandle' ? destination : source);
                if (matches && !control.arrived) { control.arrived = true; await gate; }
                return original(...args);
            };
            control.saving = syncCurrentFile().finally(() => { control.done = true; });
        }, {source, destination, boundary, native});
        try {
            await page.waitForFunction(() => typingSaveControl.arrived || typingSaveControl.done);
            assert.equal(await page.evaluate(() => typingSaveControl.arrived), true, 'Save must reach the injected I/O gate');
            await page.keyboard.type(' typed during ' + boundary);
            assert.equal(await page.evaluate(() => noteEditorContent(currentEditor)), latest,
                'Autosave must accept actual keystrokes while awaiting filesystem I/O');
        } finally {
            await page.evaluate(async () => {
                const control = typingSaveControl;
                control.release();
                try { await control.saving; }
                finally { window[control.name] = control.original; delete window.typingSaveControl; }
            });
        }
        assert.equal(await page.evaluate(() => noteEditorContent(currentEditor)), latest, 'Finishing an older save must preserve newer typing');
        await page.evaluate(async native => {
            await syncCurrentFile();
            if (!native) await syncLocalNotes();
        }, native);
        if (boundary === 'recovery') {
            const contents = await page.evaluate(async () => {
                const entries = [];
                const dir = await (await getRootDirHandle()).getDirectoryHandle('Conflicts');
                for await (const handle of dir.values()) if (handle.kind === 'file') entries.push(await (await handle.getFile()).text());
                return entries;
            });
            assert.ok(contents.includes(latest), 'Typing during conflict recovery must also reach a recovery file');
            assert.equal(await page.evaluate(source => read(source), source), 'External edit');
        } else {
            const saved = native ? await page.evaluate(destination => read(destination), destination) :
                await fs.readFile(path.join(notes, destination.slice(1)), 'utf8');
            assert.equal(saved, latest);
            if (destination !== source) assert.equal(await page.evaluate(source => exists(source), source), false);
            if (!native) {
                // Older journals compared the literal header, leaving harmless
                // case/whitespace differences marked as unfinished renames.
                await page.evaluate(async destination => {
                    stageLocalDraft(destination, noteEditorContent(currentEditor));
                    localDrafts[destination].editorTitle = '#   ' + trimPostfix(toFilename(destination), '.md').toLowerCase() + '  ';
                    persistLocalDrafts();
                    await syncLocalNotes();
                }, destination);
                assert.equal(await page.evaluate(destination => !!localDrafts[destination], destination), false);
            }
        }
    }
    if (!native) await resumeBackgroundSync(page);
}

async function verifySnapshotEditRaces(page, notes) {
    await pauseBackgroundSync(page);
    for (const boundary of ['matchesLocalBaseline', 'remove']) {
        await page.evaluate(async () => {
            await write('/Deletion race.md', 'Original race content');
            await syncLocalNotes();
            await openFile('/Deletion race.md');
        });
        await fs.unlink(path.join(notes, 'Deletion race.md'));
        const state = await page.evaluate(async boundary => {
            const original = window[boundary];
            let reached, release, held = false;
            const arrived = new Promise(resolve => { reached = resolve; });
            const gate = new Promise(resolve => { release = resolve; });
            window[boundary] = async (...args) => {
                if (args[0] === '/Deletion race.md' && !held) {
                    held = true; reached(); await gate;
                }
                return original(...args);
            };
            try {
                const syncing = syncLocalNotes();
                await waitForSafetyGate(arrived, syncing, boundary);
                currentEditor.setValue('# Deletion race\nTyped during remote deletion: ' + boundary);
                release();
                await syncing;
                return {path: currentEditor.path, content: currentEditor.getValue(),
                    draft: localDrafts['/Deletion race.md']?.content};
            } finally { release(); window[boundary] = original; }
        }, boundary);
        const content = 'Typed during remote deletion: ' + boundary;
        assert.equal(state.path, '/Deletion race.md', 'A remote deletion must not close a newly dirty editor');
        assert.equal(state.content, '# Deletion race\n' + content);
        assert.equal(state.draft, content);
        await page.evaluate(async () => { await syncCurrentFile(); await syncLocalNotes(); });
        await assert.rejects(fs.stat(path.join(notes, 'Deletion race.md')), {code: 'ENOENT'});
        assert.ok((await savedContents(path.join(notes, 'Conflicts'))).includes(content));
    }
    await resumeBackgroundSync(page);
}

async function verifyNetworkRecovery(page, notes) {
    await pauseBackgroundSync(page);
    await page.evaluate(async () => {
        await write('/Network.md', 'Network baseline');
        await write('/Network move.md', 'Move survives a lost response');
        await syncLocalNotes();
        await openFile('/Network.md');
    });
    // Failed HTTP responses and truncated JSON cannot acknowledge a draft.
    for (const failure of ['503', 'truncated', 'lost-after-write']) {
        const result = await page.evaluate(async failure => {
            const original = window.fetch;
            currentEditor.setValue('# Network\nPending ' + failure);
            window.fetch = async (...args) => {
                if (!String(args[0]).endsWith('/notes/sync')) return original(...args);
                if (failure === '503') return new Response('Unavailable', {status: 503});
                if (failure === 'truncated') return new Response('{"files":', {status: 200});
                await original(...args);
                throw new TypeError('Connection lost after server commit');
            };
            let rejected = false;
            try { await syncLocalNotes(); } catch { rejected = true; }
            finally { window.fetch = original; }
            return {rejected, syncing: isSyncingFiles, draft: localDrafts['/Network.md']?.content};
        }, failure);
        assert.deepEqual(result, {rejected: true, syncing: false, draft: 'Pending ' + failure});
        if (failure === 'lost-after-write') {
            assert.equal(await fs.readFile(path.join(notes, 'Network.md'), 'utf8'), 'Pending ' + failure);
        }
        await page.evaluate(async () => { await syncCurrentFile(); await syncLocalNotes(); });
        assert.equal(await fs.readFile(path.join(notes, 'Network.md'), 'utf8'), 'Pending ' + failure);
        assert.equal(await page.evaluate(() => !!localDrafts['/Network.md']), false);
        assert.equal((await savedContents(notes)).filter(content => content === 'Pending ' + failure).length, 1);
    }
    await page.evaluate(async () => {
        await moveFile('/Network move.md', '/Network destination.md');
        const original = window.fetch;
        window.fetch = async (...args) => {
            const response = await original(...args);
            if (String(args[0]).endsWith('/notes/sync')) throw new TypeError('Move acknowledgement lost');
            return response;
        };
        try { await syncLocalNotes(); } catch {}
        finally { window.fetch = original; }
    });
    await assert.rejects(fs.stat(path.join(notes, 'Network move.md')), {code: 'ENOENT'});
    assert.equal(await fs.readFile(path.join(notes, 'Network destination.md'), 'utf8'), 'Move survives a lost response');
    // Crash/reload and replay a move already committed by the server.
    await page.reload();
    await page.waitForFunction(() => localSyncTimer && canModifyWorkspace() && !isSyncingFiles);
    await page.evaluate(async () => { await syncLocalNotes(); await syncLocalNotes(); });
    assert.equal(await page.evaluate(() => Object.keys(localDrafts).length), 0);
    assert.equal((await savedContents(notes)).filter(content => content === 'Move survives a lost response').length, 1);
    await assert.rejects(fs.stat(path.join(notes, 'Network move.md')), {code: 'ENOENT'});
}

async function verifyStalledSync(page, notes) {
    await pauseBackgroundSync(page);
    for (const stage of ['headers', 'body']) {
        const result = await page.evaluate(async stage => {
            await write('/Stalled.md', 'Pending while waiting for ' + stage);
            const original = window.fetch;
            let sawSignal = false;
            window.fetch = async (url, options) => {
                if (!String(url).endsWith('/notes/sync')) return original(url, options);
                sawSignal = !!options?.signal;
                const stalled = () => new Promise((resolve, reject) => {
                    options?.signal?.addEventListener('abort', () => reject(options.signal.reason), {once: true});
                });
                if (stage === 'headers') return stalled();
                return {ok: true, status: 200, text: stalled};
            };
            let error, deadline;
            const start = performance.now();
            try {
                await Promise.race([
                    syncLocalNotes(),
                    new Promise((_, reject) => { deadline = setTimeout(() => reject(new Error('Sync never timed out')), 18000); }),
                ]);
            } catch (failure) { error = failure.message; }
            finally { clearTimeout(deadline); window.fetch = original; }
            return {error, sawSignal, elapsed: performance.now() - start, syncing: isSyncingFiles,
                draft: localDrafts['/Stalled.md']?.content};
        }, stage);
        assert.equal(result.sawSignal, true, 'Sync must carry an abort signal');
        assert.notEqual(result.error, 'Sync never timed out');
        assert.ok(result.error);
        assert.equal(result.syncing, false, 'A stalled response must release the sync lock');
        assert.equal(result.draft, 'Pending while waiting for ' + stage);
        await page.evaluate(() => syncLocalNotes());
        assert.equal(await fs.readFile(path.join(notes, 'Stalled.md'), 'utf8'), result.draft);
    }
    await resumeBackgroundSync(page);
}

async function verifyStalledStartup(page) {
    const tab = await page.context().newPage();
    try {
        await tab.addInitScript(() => {
            window.originalStartupFetch = window.fetch;
            window.fetch = (url, options) => {
                if (String(url).endsWith('/session')) {
                    window.sessionHadSignal = !!options?.signal;
                    return new Promise((resolve, reject) => {
                        options?.signal?.addEventListener('abort', () => reject(options.signal.reason), {once: true});
                    });
                }
                if (String(url).endsWith('/notes/sync')) return Promise.reject(new TypeError('Network unavailable at startup'));
                return window.originalStartupFetch(url, options);
            };
        });
        await tab.goto(page.url());
        await tab.waitForFunction(() => typeof localSyncTimer !== 'undefined' && localSyncTimer && !isSyncingFiles,
            null, {timeout: 18000});
        assert.equal(await tab.evaluate(() => window.sessionHadSignal), true);
        assert.equal(await tab.evaluate(() => canModifyWorkspace()), false);
        assert.equal(await tab.locator('#new-file').isDisabled(), true);
        await tab.evaluate(async () => { window.fetch = window.originalStartupFetch; await syncLocalNotes(); });
        assert.equal(await tab.evaluate(() => canModifyWorkspace()), true);
    } finally { await tab.close(); }
}

async function verifyEventsDuringStartup(page) {
    // Script interception must bypass service-worker-owned fetches. Use an
    // isolated browser context with the same server session and two real tabs.
    const context = await page.context().browser().newContext({serviceWorkers: 'block'});
    const errors = [];
    context.on('page', tab => tab.on('pageerror', error => errors.push(error.message)));
    await context.addCookies(await page.context().cookies());
    let arrived, release;
    const reached = new Promise(resolve => { arrived = resolve; });
    const gate = new Promise(resolve => { release = resolve; });
    try {
        const sender = await context.newPage();
        await sender.goto(page.url());
        await sender.waitForFunction(() => localSyncTimer && canModifyWorkspace());
        const tab = await context.newPage();
        await tab.route('**/app.js*', async route => { arrived(); await gate; await route.continue(); });
        const navigating = tab.goto(page.url());
        // Observe navigation rejection even if a preceding assertion fails.
        navigating.catch(() => {});
        await Promise.race([reached, navigating.then(() => { throw new Error('App script was not intercepted'); })]);
        await tab.waitForFunction(() => typeof syncLocalNotes === 'function' && typeof hasSelectedDiskFolder === 'undefined');
        await tab.evaluate(() => {
            window.startupStorageEvent = new Promise(resolve => window.addEventListener('storage', () => resolve(), {once: true}));
            document.dispatchEvent(new Event('visibilitychange'));
            window.dispatchEvent(new Event('beforeunload'));
        });
        await sender.evaluate(() => localStorage.setItem(LAST_SERVER_OK_KEY, 'startup-event-' + Date.now()));
        await tab.evaluate(() => window.startupStorageEvent);
        release();
        await navigating;
        await tab.waitForFunction(() => localSyncTimer && canModifyWorkspace());
        assert.deepEqual(errors, [], 'Cross-tab and lifecycle events must tolerate partially loaded scripts');
    } finally {
        release();
        await context.close();
    }
}

async function verifyCompetingTabs(page, notes) {
    await pauseBackgroundSync(page);
    await fs.writeFile(path.join(notes, 'Shared note.md'), 'Shared baseline');
    const tabs = await Promise.all([0, 1, 2].map(() => page.context().newPage()));
    try {
        for (const tab of tabs) {
            await tab.goto(page.url());
            await tab.waitForFunction(() => localSyncTimer && canModifyWorkspace());
            await pauseBackgroundSync(tab);
            await tab.evaluate(() => openFile('/Shared note.md'));
        }
        await Promise.all(tabs.map((tab, i) => tab.evaluate(i => {
            currentEditor.setValue('# Shared note\nIndependent tab edit ' + i);
        }, i)));
        await Promise.all(tabs.map(tab => tab.evaluate(async () => { await syncCurrentFile(); await syncLocalNotes(); })));
        const saved = await savedContents(notes);
        for (let i = 0; i < tabs.length; i++) assert.ok(saved.includes('Independent tab edit ' + i), 'Every competing edit must survive');
        // A subsequent ordinary edit must save using the version now displayed.
        for (const tab of tabs) await tab.evaluate(() => syncLocalNotes());
        await tabs[0].evaluate(async () => {
            currentEditor.setValue('# Shared note\nEdit after conflicts settled');
            await syncCurrentFile();
            await syncLocalNotes();
        });
        assert.equal(await fs.readFile(path.join(notes, 'Shared note.md'), 'utf8'), 'Edit after conflicts settled');
    } finally { await Promise.all(tabs.map(tab => tab.close())); }
    await resumeBackgroundSync(page);
}

async function verifyServerRestart(page, notes, {restartServer}) {
    await pauseBackgroundSync(page);
    await page.evaluate(async () => {
        await write('/Restart.md', 'Before backend restart');
        await syncLocalNotes();
        await openFile('/Restart.md');
    });
    await restartServer(async () => {
        await page.evaluate(async () => {
            currentEditor.setValue('# Restart\nTyped while the backend was stopped');
            await syncCurrentFile();
        });
        assert.equal(await page.evaluate(() => localDrafts['/Restart.md']?.content), 'Typed while the backend was stopped');
        assert.equal(await fs.readFile(path.join(notes, 'Restart.md'), 'utf8'), 'Before backend restart');
    });
    await page.evaluate(() => syncLocalNotes());
    assert.equal(await fs.readFile(path.join(notes, 'Restart.md'), 'utf8'), 'Typed while the backend was stopped');
    assert.equal(await page.evaluate(() => canModifyWorkspace() && !localDrafts['/Restart.md']), true);
    await resumeBackgroundSync(page);
}

async function verifyLiveDraftRecovery(page, notes) {
    await pauseBackgroundSync(page);
    await page.evaluate(async () => {
        await write('/Live recovery.md', 'Before recovery');
        await syncLocalNotes();
        await openFile('/Live recovery.md');
        currentEditor.setValue('# Live recovery\nDraft adopted by another tab');
    });
    const recovering = await page.context().newPage();
    try {
        await recovering.addInitScript(() => {
            Object.defineProperty(document, 'visibilityState', {configurable: true, get: () => 'hidden'});
        });
        await recovering.goto(page.url());
        await recovering.waitForFunction(() => localSyncTimer && canModifyWorkspace());
        await pauseBackgroundSync(recovering);
        // The original tab remains alive after another tab reads its journal.
        await page.evaluate(() => currentEditor.setValue('# Live recovery\nNewer typing in the original tab'));
        await recovering.evaluate(() => syncLocalNotes());
        assert.equal(await page.evaluate(() => Object.keys(localStorage).some(key =>
            key.startsWith(LOCAL_JOURNAL_PREFIX) && JSON.parse(localStorage.getItem(key)).draft.content === 'Newer typing in the original tab')), true,
        'Acknowledging an adopted draft must not retire its owner\'s newer typing');
        // Reload without saving: only the journal can supply the new content.
        await page.reload();
        await page.waitForFunction(() => localSyncTimer && canModifyWorkspace() && !isSyncingFiles && !isMessingWithCurrentEditor);
        await page.evaluate(async () => { await syncCurrentFile(); await syncLocalNotes(); });
        assert.ok((await savedContents(notes)).includes('Newer typing in the original tab'));
    } finally { await recovering.close(); }
}

async function verifyStaleDeletionRecovery(page, notes) {
    await pauseBackgroundSync(page);
    for (const action of ['delete', 'move']) {
        await page.evaluate(async action => {
            await write('/Stale deletion.md', 'Original ' + action);
            await syncLocalNotes();
            await openFile('/Stale deletion.md');
            if (action === 'delete') await remove('/Stale deletion.md');
            else await moveFile('/Stale deletion.md', '/Stale destination.md');
        }, action);
        await fs.writeFile(path.join(notes, 'Stale deletion.md'), 'Other device edited before ' + action);
        await page.evaluate(() => syncLocalNotes());
        assert.equal(await fs.readFile(path.join(notes, 'Stale deletion.md'), 'utf8'), 'Other device edited before ' + action);
        assert.equal(await page.evaluate(() => pendingFileDeletes.has('/Stale deletion.md')), false);
        assert.equal(await page.evaluate(() => read('/Stale deletion.md')), 'Other device edited before ' + action);
        await page.reload();
        await page.waitForFunction(() => localSyncTimer && canModifyWorkspace() && !isSyncingFiles && !isMessingWithCurrentEditor);
        await pauseBackgroundSync(page);
        await page.evaluate(() => syncLocalNotes());
        assert.equal(await fs.readFile(path.join(notes, 'Stale deletion.md'), 'utf8'), 'Other device edited before ' + action,
            'Cancelled deletion must not return after reload');
        if (action === 'move') assert.equal(await fs.readFile(path.join(notes, 'Stale destination.md'), 'utf8'), 'Original move');
    }
    await resumeBackgroundSync(page);
}

async function verifyNativeConcurrentEdits(page) {
    await pauseBackgroundSync(page);
    await page.evaluate(async () => {
        // Pin the same actual directory as the default for a fresh tab.
        await saveDirectoryHandle(await getRootDirHandle());
        await write('/Native shared.md', 'Native shared baseline');
        files = await loadLocalFiles(await getRootDirHandle());
        await openFile('/Native shared.md');
    });
    const tab = await page.context().newPage();
    try {
        await tab.goto(page.url());
        await tab.waitForFunction(() => hasSelectedDiskFolder() && canModifyWorkspace() && currentEditor?.path && !isMessingWithCurrentEditor);
        await pauseBackgroundSync(tab);
        // Independently choose the same previously unregistered directory in
        // both tabs. Slow persistence widens the initial-selection race.
        await page.evaluate(async () => {
            const root = await navigator.storage.getDirectory();
            const selected = await root.getDirectoryHandle('simultaneous-selection', {create: true});
            const writer = await (await selected.getFileHandle('Native shared.md', {create: true})).createWritable();
            await writer.write('Native shared baseline');
            await writer.close();
        });
        await Promise.all([page, tab].map(tab => tab.evaluate(async () => {
            const original = handleStoreRequest;
            handleStoreRequest = async (mode, action) => {
                if (mode === 'readwrite') await new Promise(resolve => setTimeout(resolve, 100));
                return original(mode, action);
            };
            try {
                const root = await navigator.storage.getDirectory();
                const selected = await root.getDirectoryHandle('simultaneous-selection');
                window.showDirectoryPicker = async () => selected;
                await openDir();
                await openFile('/Native shared.md');
            } finally { handleStoreRequest = original; }
        })));
        assert.equal(await tab.evaluate(() => selectedDiskWorkspaceID()), await page.evaluate(() => selectedDiskWorkspaceID()));
        await Promise.all([page, tab].map((tab, i) => tab.evaluate(i => {
            currentEditor.setValue('# Native shared\nNative tab edit ' + i);
        }, i)));
        await Promise.all([page, tab].map(tab => tab.evaluate(() => syncCurrentFile())));
        const contents = await page.evaluate(async () => {
            const contents = [await read('/Native shared.md')];
            const dir = await (await getRootDirHandle()).getDirectoryHandle('Conflicts');
            for await (const handle of dir.values()) {
                if (handle.kind === 'file') contents.push(await (await handle.getFile()).text());
            }
            return contents;
        });
        assert.ok(contents.includes('Native tab edit 0'));
        assert.ok(contents.includes('Native tab edit 1'));
    } finally { await tab.close(); }
}

async function verifyOfflineAppReload(page, notes) {
    await pauseBackgroundSync(page);
    assert.equal(await page.evaluate(() => !!navigator.serviceWorker.controller), true);
    await page.evaluate(async () => {
        await write('/Offline reload.md', 'Before losing internet');
        await syncLocalNotes();
        await openFile('/Offline reload.md');
    });
    // Go fully offline, including HTML, configuration, scripts and session API;
    // aborting only /notes/sync cannot exercise service-worker recovery.
    await page.context().setOffline(true);
    try {
        await page.evaluate(() => currentEditor.setValue('# Offline reload\nOffline edit survives full app reload'));
        await page.reload();
        assert.equal(await page.evaluate(() => window.FILES_MD_LOCAL_SERVER), true, 'Offline startup must retain the server workspace mode');
        await page.waitForFunction(() => localSyncTimer && !isSyncingFiles && !isMessingWithCurrentEditor);
        assert.equal(await page.evaluate(() => canModifyWorkspace()), false);
        assert.equal(await page.evaluate(() => currentEditor.getValue()), '# Offline reload\nOffline edit survives full app reload');
        assert.equal(await page.locator('#new-file').isDisabled(), true);
    } finally { await page.context().setOffline(false); }
    await page.evaluate(async () => { await syncLocalNotes(); await syncLocalNotes(); });
    assert.equal(await fs.readFile(path.join(notes, 'Offline reload.md'), 'utf8'), 'Offline edit survives full app reload');
    assert.equal(await page.evaluate(() => canModifyWorkspace() && !localDrafts['/Offline reload.md']), true);
}

module.exports = {verifyTypingDuringSave, verifyNetworkRecovery, verifySnapshotEditRaces, verifyStalledSync, verifyCompetingTabs,
    verifyServerRestart, verifyNativeConcurrentEdits, verifyOfflineAppReload, verifyLiveDraftRecovery, verifyStaleDeletionRecovery,
    verifyStalledStartup, verifyEventsDuringStartup};
