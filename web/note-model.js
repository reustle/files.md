// Durable note metadata. No editor, DOM, transport, or filesystem dependencies.
(function (root, factory) {
    const api = factory();
    if (typeof module === 'object' && module.exports) module.exports = api;
    else root.NoteModel = api;
})(globalThis, function () {
    'use strict';

    let sequence = 0;
    const newID = () => globalThis.crypto?.randomUUID?.() ||
        Date.now().toString(36) + '-' + (++sequence).toString(36) + '-' + Math.random().toString(36).slice(2);

    class RecoveryJournal {
        constructor(storage, prefix, {id = newID} = {}) {
            this.storage = storage;
            this.prefix = prefix;
            this.id = id;
        }

        entries() {
            const entries = [];
            const keys = Array.from({length: this.storage.length}, (_, i) => this.storage.key(i));
            for (const key of keys) {
                if (!key?.startsWith(this.prefix)) continue;
                const raw = this.storage.getItem(key);
                try { entries.push({key, raw, value: JSON.parse(raw)}); }
                catch { /* Unreadable recovery data stays available for manual recovery. */ }
            }
            return entries;
        }

        put(value, key = this.prefix + this.id()) {
            const raw = JSON.stringify(value);
            this.storage.setItem(key, raw);
            return {key, raw, value: JSON.parse(raw)};
        }

        retire(entry) {
            // An adopted record may still belong to a live tab. Never retire a
            // value that changed after we read or sent it.
            if (this.storage.getItem(entry.key) !== entry.raw) return false;
            this.storage.removeItem(entry.key);
            return true;
        }

        replace(records, known) {
            const retained = new Set();
            for (const record of records) {
                let key = record.key || this.prefix + this.id();
                let value = record.value(key);
                let raw = JSON.stringify(value);
                if (known.has(key) && known.get(key) !== raw) {
                    key = this.prefix + this.id();
                    value = record.value(key);
                    raw = JSON.stringify(value);
                }
                if (known.get(key) !== raw) this.storage.setItem(key, raw);
                known.set(key, raw);
                retained.add(key);
            }
            // All replacements must be durable before any prior record is
            // retired. A quota failure leaves the previous recovery data intact.
            for (const [key, raw] of known) {
                if (retained.has(key)) continue;
                this.retire({key, raw});
                known.delete(key);
            }
        }

        beginMove(frame, destination) {
            return this.put({schema: 1, kind: 'move', operationId: this.id(),
                noteId: frame.noteId, revision: frame.revision, editId: frame.editId,
                source: frame.path, destination, content: frame.content,
                editorTitle: frame.title, version: frame.version, phase: 'prepared'});
        }

        moves() {
            return this.entries().filter(({value}) => value?.schema === 1 && value.kind === 'move' &&
                ['noteId', 'operationId', 'source', 'destination', 'content', 'version'].every(key => typeof value[key] === 'string') &&
                value.source !== value.destination && ['prepared', 'destination-saved', 'mirrored'].includes(value.phase));
        }

        advance(entry, phase) {
            if (this.storage.getItem(entry.key) !== entry.raw) throw new Error('Recovery operation changed');
            return this.put({...entry.value, phase}, entry.key);
        }
    }

    class NoteRegistry {
        constructor(storage, prefix, {id = newID} = {}) {
            this.records = new RecoveryJournal(storage, prefix, {id});
            this.id = id;
        }

        all() {
            return this.records.entries().filter(entry => typeof entry.value?.noteId === 'string' &&
                typeof entry.value?.path === 'string').map(entry => entry.value);
        }

        get(noteId) {
            const raw = this.records.storage.getItem(this.records.prefix + encodeURIComponent(noteId));
            if (!raw) return null;
            try { return JSON.parse(raw); } catch { return null; }
        }

        store(note) {
            const key = this.records.prefix + encodeURIComponent(note.noteId);
            if (this.records.storage.getItem(key) !== JSON.stringify(note)) this.records.put(note, key);
            return note;
        }

        identify(path, preferredId) {
            // Editors carry their identity through moves; a stale tab cannot
            // silently redirect that identity by looking up its old path.
            if (preferredId && this.get(preferredId)) return preferredId;
            const existing = this.all().find(note => note.path === path && !note.deleted);
            if (existing) return existing.noteId;
            // First discovery is deterministic across tabs without a read/write
            // race. Once moved/deleted, a new note at the old path gets a new ID.
            const initial = 'note:' + path;
            const noteId = preferredId || (this.get(initial) ? this.id() : initial);
            this.store({noteId, path, version: null, deleted: false});
            return noteId;
        }

        moved(noteId, path) {
            const previous = this.get(noteId);
            return this.store({...previous, noteId, path, deleted: false});
        }

        observed(noteId, path, version) {
            const previous = this.get(noteId);
            if (previous?.path !== path) return;
            this.store({...previous, version, deleted: false});
        }

        deleted(noteId) {
            const previous = this.get(noteId);
            if (previous) this.store({...previous, deleted: true});
        }

        reconcile(snapshot, pending = new Set()) {
            const old = this.all().filter(note => !note.deleted);
            const paths = new Set(snapshot.map(note => note.path));
            const unmatched = snapshot.filter(note => !old.some(item => item.path === note.path));
            for (const note of old) {
                if (paths.has(note.path) || pending.has(note.noteId) || !note.version) continue;
                const candidates = unmatched.filter(item => item.version === note.version);
                const sources = old.filter(item => !paths.has(item.path) && item.version === note.version);
                // Only an unambiguous, unchanged external rename can retain an
                // identity. Similar text alone is never evidence of a move.
                if (candidates.length === 1 && sources.length === 1) {
                    this.moved(note.noteId, candidates[0].path);
                    unmatched.splice(unmatched.indexOf(candidates[0]), 1);
                } else this.deleted(note.noteId);
            }
            for (const note of snapshot) {
                const id = this.identify(note.path);
                this.observed(id, note.path, note.version);
            }
        }
    }

    return {RecoveryJournal, NoteRegistry, newID};
});
