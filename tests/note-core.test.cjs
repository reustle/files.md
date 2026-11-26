const test = require('node:test');
const assert = require('node:assert/strict');
const {RecoveryJournal, NoteRegistry} = require('../web/note-model.js');
const {WorkspaceCoordinator} = require('../web/note-coordinator.js');
const {NativeNoteStorage, ServerNoteStorage, contentVersion} = require('../web/note-storage.js');

class MemoryStorage {
    constructor() { this.data = new Map(); this.fail = () => false; }
    get length() { return this.data.size; }
    key(index) { return [...this.data.keys()][index]; }
    getItem(key) { return this.data.get(key) ?? null; }
    setItem(key, value) { if (this.fail(key, value)) throw new Error('Quota exceeded'); this.data.set(key, value); }
    removeItem(key) { this.data.delete(key); }
}
function gate() {
    let resolve, reject;
    const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
    return {promise, resolve, reject};
}
const ids = () => { let value = 0; return () => 'id-' + ++value; };
const frame = (changes = {}) => ({noteId: 'note', path: '/Note.md', content: 'first', version: '', ...changes});

test('mutation queue serializes work and continues after a failure', async () => {
    const coordinator = new WorkspaceCoordinator();
    const entered = gate(), release = gate(), events = [];
    const first = coordinator.run('save', async () => { events.push('save'); entered.resolve(); await release.promise; throw new Error('write failed'); });
    const rejected = assert.rejects(first, /write failed/);
    const second = coordinator.run('move', () => events.push('move'));
    await entered.promise;
    assert.deepEqual(events, ['save']);
    assert.equal(coordinator.pending, 2);
    release.resolve();
    await rejected;
    await second;
    assert.deepEqual(events, ['save', 'move']);
    assert.equal(coordinator.pending, 0);
    assert.equal(coordinator.active, null);
});

test('explicit nested transactions are reentrant; foreign and expired tokens fail', async () => {
    const coordinator = new WorkspaceCoordinator(), other = new WorkspaceCoordinator();
    let old;
    await coordinator.run('move', async token => {
        old = token;
        assert.equal(await coordinator.run('save', () => 42, token), 42);
        await assert.rejects(other.run('save', () => {}, token), /Invalid mutation token/);
    });
    await assert.rejects(coordinator.run('save', () => {}, old), /Invalid mutation token/);
});

test('a blocked workspace does not block another workspace', async () => {
    const blocked = gate(), first = new WorkspaceCoordinator(), second = new WorkspaceCoordinator();
    const waiting = first.run('sync', () => blocked.promise);
    assert.equal(await second.run('save', () => 'saved'), 'saved');
    blocked.resolve();
    await waiting;
});

test('typing during I/O remains dirty and rebases only onto the acknowledged version', async () => {
    const coordinator = new WorkspaceCoordinator({id: ids()});
    const entered = gate(), release = gate();
    const first = coordinator.edit(frame());
    const saving = coordinator.save({save: async sent => { entered.resolve(); await release.promise; return {version: 'v1', content: sent.content}; }}, first);
    await entered.promise;
    const latest = coordinator.edit(frame({content: 'second'}));
    release.resolve();
    const result = await saving;
    assert.equal(result.acknowledged, false);
    const state = coordinator.notes.get('note');
    assert.equal(state.phase, 'dirty');
    assert.equal(state.frame.content, 'second');
    assert.equal(state.frame.version, 'v1');
    assert.equal(state.frame.editId, latest.editId);
    await coordinator.save({save: async () => ({version: 'v2'})}, state.frame);
    assert.equal(coordinator.notes.get('note').phase, 'synced');
});

test('an edit followed by undo is still a newer revision than an in-flight save', () => {
    const coordinator = new WorkspaceCoordinator({id: ids()});
    const first = coordinator.edit(frame());
    coordinator.edit(frame({content: 'second'}));
    const undone = coordinator.edit(frame());
    assert.notEqual(first.editId, undone.editId);
    assert.equal(coordinator.acknowledge(first, {version: 'v1'}), false);
    assert.equal(coordinator.notes.get('note').phase, 'dirty');
});

test('acknowledging the old path cannot clear or rebase a pending rename', () => {
    const coordinator = new WorkspaceCoordinator();
    const original = coordinator.edit(frame());
    coordinator.edit(frame({path: '/Renamed.md'}));
    assert.equal(coordinator.acknowledge(original, {version: 'old-path-version'}), false);
    assert.equal(coordinator.notes.get('note').frame.path, '/Renamed.md');
    assert.equal(coordinator.notes.get('note').frame.version, '');
});

test('an old failed request cannot mark newer typing as failed', () => {
    const coordinator = new WorkspaceCoordinator();
    const old = coordinator.edit(frame());
    coordinator.edit(frame({content: 'newer'}));
    coordinator.failed(old, new Error('offline'));
    assert.equal(coordinator.notes.get('note').phase, 'dirty');
});

test('a late acknowledgement cannot make an already-synced newer revision dirty', () => {
    const coordinator = new WorkspaceCoordinator();
    const old = coordinator.edit(frame());
    const current = coordinator.edit(frame({content: 'newer'}));
    coordinator.acknowledge(current, {version: 'newer-version'});
    assert.equal(coordinator.acknowledge(old, {version: 'older-version'}), false);
    assert.equal(coordinator.notes.get('note').phase, 'synced');
    assert.equal(coordinator.notes.get('note').frame.version, 'newer-version');
});

test('a completed rename can advance the baseline without acknowledging newer typing', () => {
    const coordinator = new WorkspaceCoordinator();
    const pending = coordinator.edit(frame({path: '/Renamed.md', content: 'newer typing', version: 'source-version'}));
    const rebased = coordinator.edit({...pending, version: 'destination-version'});
    assert.equal(rebased.editId, pending.editId);
    assert.equal(rebased.version, 'destination-version');
    assert.equal(coordinator.notes.get('note').phase, 'dirty');
});

test('restored revisions survive reload and remain unchanged until an actual edit', () => {
    const first = new WorkspaceCoordinator();
    const pending = first.edit(frame());
    const restored = new WorkspaceCoordinator();
    assert.deepEqual(restored.restore(JSON.parse(JSON.stringify(pending))), pending);
    assert.equal(restored.edit(frame()).editId, pending.editId);
    assert.equal(restored.edit(frame({content: 'after reload'})).revision, pending.revision + 1);
});

test('journal retirement compares the exact value read by the recovering tab', () => {
    const storage = new MemoryStorage(), journal = new RecoveryJournal(storage, 'draft:', {id: ids()});
    const adopted = journal.put({content: 'old'});
    const newer = journal.put({content: 'new'}, adopted.key);
    assert.equal(journal.retire(adopted), false);
    assert.deepEqual(journal.entries()[0], newer);
    assert.equal(journal.retire(newer), true);
});

test('quota failure while replacing a journal cannot remove older recovery records', () => {
    const storage = new MemoryStorage(), journal = new RecoveryJournal(storage, 'draft:', {id: ids()}), known = new Map();
    const old = journal.put({content: 'old'});
    known.set(old.key, old.raw);
    storage.fail = (key, value) => value.includes('second');
    assert.throws(() => journal.replace([
        {key: old.key, value: () => ({content: 'first replacement'})},
        {value: () => ({content: 'second replacement'})},
    ], known), /Quota/);
    assert.equal(storage.getItem(old.key), old.raw);
    assert.ok(journal.entries().some(entry => entry.value.content === 'first replacement'));
});

test('unreadable journal records are retained', () => {
    const storage = new MemoryStorage(), journal = new RecoveryJournal(storage, 'draft:');
    storage.setItem('draft:broken', '{truncated');
    journal.replace([], new Map());
    assert.deepEqual(journal.entries(), []);
    assert.equal(storage.getItem('draft:broken'), '{truncated');
});

test('invalid or future move schemas remain stored but are never executed', () => {
    const storage = new MemoryStorage(), journal = new RecoveryJournal(storage, 'operations:');
    journal.put({schema: 1, kind: 'move', source: '/A.md'});
    journal.put({schema: 2, kind: 'move', source: '/A.md', destination: '/B.md'});
    const valid = journal.beginMove(frame(), '/Moved.md');
    assert.deepEqual(journal.moves(), [valid]);
    assert.equal(storage.length, 3);
});

test('note identity survives rename, reload, and independent tab lookup', () => {
    const storage = new MemoryStorage(), first = new NoteRegistry(storage, 'notes:'), second = new NoteRegistry(storage, 'notes:');
    const id = first.identify('/Before.md');
    assert.equal(second.identify('/Before.md'), id);
    first.moved(id, '/After.md');
    assert.equal(new NoteRegistry(storage, 'notes:').identify('/After.md'), id);
    assert.notEqual(second.identify('/Before.md'), id, 'A newly created file at the old path is a different note');
    assert.equal(first.get(id).path, '/After.md');
});

test('recreating a deleted note gets a distinct identity', () => {
    const registry = new NoteRegistry(new MemoryStorage(), 'notes:');
    const id = registry.identify('/Note.md');
    registry.deleted(id);
    assert.notEqual(registry.identify('/Note.md'), id);
});

test('external rename reconciliation keeps identity only for an unambiguous unchanged version', () => {
    const registry = new NoteRegistry(new MemoryStorage(), 'notes:');
    registry.reconcile([{path: '/Old.md', version: 'hash'}]);
    const id = registry.identify('/Old.md');
    registry.reconcile([{path: '/New.md', version: 'hash'}]);
    assert.equal(registry.identify('/New.md'), id);
    registry.reconcile([{path: '/A.md', version: 'hash'}, {path: '/B.md', version: 'hash'}]);
    assert.notEqual(registry.identify('/A.md'), id);
    assert.notEqual(registry.identify('/B.md'), id);
});

test('external reconciliation does not redirect a pending edit', () => {
    const registry = new NoteRegistry(new MemoryStorage(), 'notes:');
    registry.reconcile([{path: '/Old.md', version: 'hash'}]);
    const id = registry.identify('/Old.md');
    registry.reconcile([{path: '/New.md', version: 'hash'}], new Set([id]));
    assert.equal(registry.get(id).path, '/Old.md');
    assert.notEqual(registry.identify('/New.md'), id);
});

async function fixture(kind) {
    const files = new Map([['/Note.md', 'original']]);
    const control = {failWrite: false, lostReply: false, afterWrite: async () => {}};
    const native = new NativeNoteStorage({
        read: async path => files.get(path),
        write: async (path, content) => {
            if (control.failWrite) throw new Error('disk full');
            files.set(path, content);
            await control.afterWrite(path);
        },
        remove: async path => files.delete(path),
    });
    const server = new ServerNoteStorage({request: async ({writes = [], deletes = []}) => {
        const conflicts = {};
        for (const write of writes) {
            const current = await native.read('/' + write.path);
            if (current?.content !== write.content && (current?.version || '') !== write.version) conflicts[write.path] = '';
        }
        for (const deletion of deletes) {
            const current = await native.read('/' + deletion.path);
            if (current && current.version !== deletion.version) conflicts[deletion.path] = '';
        }
        if (Object.keys(conflicts).length) {
            for (const write of writes) {
                if (!Object.hasOwn(conflicts, write.path)) continue;
                const result = await native.preserveConflict({...write, path: '/' + write.path});
                conflicts[write.path] = result.recoveryPath.slice(1);
            }
        } else {
            for (const write of writes) {
                const result = await native.save({...write, path: '/' + write.path});
                if (result.conflict) conflicts[write.path] = result.recoveryPath.slice(1);
            }
            for (const deletion of deletes) {
                const current = await native.read('/' + deletion.path);
                if (current && current.version !== deletion.version) conflicts[deletion.path] = '';
            }
            if (!Object.keys(conflicts).length) for (const deletion of deletes) await native.remove({...deletion, path: '/' + deletion.path});
        }
        if (control.lostReply) { control.lostReply = false; throw new Error('reply lost'); }
        const snapshot = {files: {}, directories: [], conflicts};
        for (const path of files.keys()) snapshot.files[path.slice(1)] = await native.read(path);
        return {ok: !Object.keys(conflicts).length, status: Object.keys(conflicts).length ? 409 : 200, text: async () => JSON.stringify(snapshot)};
    }});
    return {storage: kind === 'native' ? native : server, files, control, version: await contentVersion('original')};
}

for (const kind of ['native', 'server']) {
    test(`${kind}: identical source content cannot acknowledge a cancelled stale move`, async () => {
        const {storage, files} = await fixture(kind);
        const result = await storage.move(frame({content: 'original', version: 'stale'}), '/Moved.md');
        assert.equal(result.conflict, true);
        assert.equal(files.get('/Note.md'), 'original');
        assert.equal(files.has('/Moved.md'), false);
        assert.equal(files.get(result.recoveryPath), 'original');
    });

    test(`${kind}: a stale move preserves the browser content and the external source`, async () => {
        const {storage, files, version} = await fixture(kind);
        files.set('/Note.md', 'external before move');
        const result = await storage.move(frame({content: 'my pending move', version}), '/Moved.md');
        assert.equal(result.conflict, true);
        assert.equal(files.get('/Note.md'), 'external before move');
        assert.equal(files.get(result.recoveryPath), 'my pending move');
        assert.equal(files.has('/Moved.md'), false);
    });

    test(`${kind}: failure to preserve a conflict does not acknowledge or overwrite anything`, async () => {
        const {storage, files, control} = await fixture(kind);
        control.failWrite = true;
        await assert.rejects(storage.save(frame({content: 'keep my draft', version: 'stale'})), /disk full/);
        assert.deepEqual([...files], [['/Note.md', 'original']]);
    });

    test(`${kind}: expected-version saves, retries, and conflicting versions preserve both contents`, async () => {
        const {storage, files, version} = await fixture(kind);
        const saved = await storage.save(frame({content: 'saved', version}));
        assert.equal(saved.conflict, false);
        assert.equal(files.get('/Note.md'), 'saved');
        assert.equal((await storage.save(frame({content: 'saved', version}))).conflict, false);
        const conflict = await storage.save(frame({content: 'stale edit', version}));
        assert.equal(conflict.conflict, true);
        assert.equal(files.get('/Note.md'), 'saved');
        assert.equal(files.get(conflict.recoveryPath), 'stale edit');
        assert.equal((await storage.save(frame({content: 'stale edit', version}))).recoveryPath, conflict.recoveryPath);
    });

    test(`${kind}: conflict-copy collisions retain existing content and retry at one stable path`, async () => {
        const {storage, files} = await fixture(kind);
        const first = await storage.preserveConflict(frame({content: 'pending'}));
        files.set(first.recoveryPath, 'reserved recovery note');
        const second = await storage.preserveConflict(frame({content: 'pending'}));
        assert.notEqual(second.recoveryPath, first.recoveryPath);
        assert.equal((await storage.preserveConflict(frame({content: 'pending'}))).recoveryPath, second.recoveryPath);
        assert.equal(files.get(first.recoveryPath), 'reserved recovery note');
    });

    test(`${kind}: failed destination write keeps the source`, async () => {
        const {storage, files, control, version} = await fixture(kind);
        control.failWrite = true;
        await assert.rejects(storage.move(frame({content: 'original', version}), '/Moved.md'), /disk full/);
        assert.equal(files.get('/Note.md'), 'original');
        assert.equal(files.has('/Moved.md'), false);
    });

    test(`${kind}: move retries are idempotent and stale deletion is refused`, async () => {
        const {storage, files, version} = await fixture(kind);
        const moving = frame({content: 'original', version});
        assert.equal((await storage.move(moving, '/Moved.md')).conflict, false);
        assert.equal((await storage.move(moving, '/Moved.md')).conflict, false);
        assert.deepEqual([...files], [['/Moved.md', 'original']]);
        files.set('/Moved.md', 'external');
        assert.equal((await storage.remove({...moving, path: '/Moved.md'})).conflict, true);
        assert.equal(files.get('/Moved.md'), 'external');
    });

    test(`${kind}: an external source edit during destination writing cancels deletion`, async () => {
        const {storage, files, control, version} = await fixture(kind);
        control.afterWrite = async path => { if (path === '/Moved.md') files.set('/Note.md', 'external'); };
        assert.equal((await storage.move(frame({content: 'original', version}), '/Moved.md')).conflict, true);
        assert.equal(files.get('/Note.md'), 'external');
        assert.equal(files.get('/Moved.md'), 'original');
    });
}

test('native move intent replays after a crash between destination persistence and source removal', async () => {
    const {storage, files, version} = await fixture('native');
    const backing = new MemoryStorage(), journal = new RecoveryJournal(backing, 'operations:');
    let intent = journal.beginMove(frame({content: 'original', version}), '/Moved.md');
    await assert.rejects(storage.move(frame({content: 'original', version}), '/Moved.md', {
        destinationSaved: async () => { intent = journal.advance(intent, 'destination-saved'); throw new Error('crash'); },
    }), /crash/);
    assert.equal(files.get('/Note.md'), 'original');
    assert.equal(files.get('/Moved.md'), 'original');
    const reloaded = new RecoveryJournal(backing, 'operations:');
    const pending = reloaded.entries()[0];
    assert.equal(pending.value.phase, 'destination-saved');
    const result = await storage.move({...pending.value, path: pending.value.source}, pending.value.destination);
    assert.equal(result.conflict, false);
    reloaded.retire(pending);
    assert.deepEqual([...files], [['/Moved.md', 'original']]);
    assert.deepEqual(reloaded.entries(), []);
});

test('lost server move acknowledgement can be retried without resurrecting the source', async () => {
    const {storage, files, control, version} = await fixture('server');
    control.lostReply = true;
    const moving = frame({content: 'original', version});
    await assert.rejects(storage.move(moving, '/Moved.md'), /reply lost/);
    assert.equal((await storage.move(moving, '/Moved.md')).conflict, false);
    assert.deepEqual([...files], [['/Moved.md', 'original']]);
});

for (const stage of ['headers', 'body']) {
    test(`server deadline aborts stalled ${stage} using a controlled clock`, async () => {
        let advance, cancelled = false;
        const reached = gate();
        const storage = new ServerNoteStorage({
            schedule: callback => { advance = callback; return 'timer'; },
            cancel: timer => { assert.equal(timer, 'timer'); cancelled = true; },
            request: async (_, signal) => {
                const stall = () => new Promise((resolve, reject) => {
                    signal.addEventListener('abort', () => reject(signal.reason), {once: true});
                    reached.resolve();
                });
                return stage === 'headers' ? stall() : {ok: true, status: 200, text: stall};
            },
        });
        const syncing = storage.sync({});
        const rejected = assert.rejects(syncing, {name: 'AbortError'});
        await reached.promise;
        advance();
        await rejected;
        assert.equal(cancelled, true);
    });
}

for (const response of [
    {ok: false, status: 503, body: 'unavailable'},
    {ok: true, status: 200, body: '{truncated'},
    {ok: true, status: 200, body: '{"files":{},"directories":null}'},
]) {
    test(`server rejects invalid acknowledgement ${response.status}: ${response.body}`, async () => {
        const storage = new ServerNoteStorage({request: async () => ({...response, text: async () => response.body})});
        await assert.rejects(storage.save(frame()), /Sync failed/);
    });
}
