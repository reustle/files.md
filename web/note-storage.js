// Both storage implementations expose read/save/move/remove/preserveConflict.
// Versions are opaque to callers. Adapters acknowledge only completed I/O.
(function (root, factory) {
    const api = factory();
    if (typeof module === 'object' && module.exports) module.exports = api;
    else root.NoteStorage = api;
})(globalThis, function () {
    'use strict';

    class StorageError extends Error {
        constructor(message, status = 0) { super(message); this.status = status; }
    }

    async function contentVersion(content) {
        const bytes = new TextEncoder().encode(content);
        const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
        return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
    }

    class ServerNoteStorage {
        constructor({request, timeout = 15000, schedule = (fn, ms) => setTimeout(fn, ms), cancel = timer => clearTimeout(timer)}) {
            this.request = request;
            this.timeout = timeout;
            this.schedule = schedule;
            this.cancel = cancel;
        }

        async sync(changes) {
            const controller = new AbortController();
            const timer = this.schedule(() => controller.abort(), this.timeout);
            try {
                const response = await this.request(changes, controller.signal);
                const body = await response.text();
                let snapshot;
                try { snapshot = JSON.parse(body); } catch { /* Report malformed responses without acknowledging writes. */ }
                if ((!response.ok && response.status !== 409) || !snapshot?.files || !Array.isArray(snapshot.directories)) {
                    throw new StorageError(`Sync failed (${response.status}): ${body}`, response.status);
                }
                return snapshot;
            } finally { this.cancel(timer); }
        }

        async read(path) {
            const snapshot = await this.sync({});
            const note = snapshot.files[path.slice(1)];
            return note ? {...note, path} : null;
        }

        result(snapshot, frame) {
            const recovery = snapshot.conflicts?.[frame.path.slice(1)];
            const note = snapshot.files[recovery || frame.path.slice(1)];
            if (note?.content !== frame.content) throw new StorageError('Storage did not acknowledge the requested content');
            return {version: note.version, content: note.content, conflict: recovery !== undefined,
                recoveryPath: recovery ? '/' + recovery : undefined, snapshot};
        }

        async save(frame) {
            return this.result(await this.sync({writes: [{path: frame.path.slice(1), content: frame.content, version: frame.version || ''}]}), frame);
        }

        async move(frame, destination) {
            const snapshot = await this.sync({
                writes: [{path: destination.slice(1), content: frame.content, version: ''}],
                deletes: frame.version ? [{path: frame.path.slice(1), version: frame.version}] : [],
            });
            if (Object.hasOwn(snapshot.conflicts || {}, frame.path.slice(1)) && !snapshot.files[destination.slice(1)]) {
                const preserved = await this.preserveConflict(frame);
                // Identical bytes at the source can acknowledge preservation,
                // but they do not mean the requested move actually happened.
                return {...preserved, conflict: true, recoveryPath: preserved.recoveryPath || frame.path};
            }
            const result = this.result(snapshot, {...frame, path: destination});
            return {...result, conflict: result.conflict || Object.hasOwn(snapshot.conflicts || {}, frame.path.slice(1))};
        }

        async remove(frame) {
            const snapshot = await this.sync({deletes: [{path: frame.path.slice(1), version: frame.version}]});
            return {conflict: Object.hasOwn(snapshot.conflicts || {}, frame.path.slice(1)), snapshot};
        }

        preserveConflict(frame) { return this.save({...frame, version: 'preserve-conflict'}); }
    }

    class NativeNoteStorage {
        constructor({read, write, remove, version = contentVersion}) {
            this.readContent = read;
            this.writeContent = write;
            this.removeFile = remove;
            this.version = version;
        }

        async read(path) {
            const content = await this.readContent(path);
            return content === undefined ? null : {path, content, version: await this.version(content)};
        }

        async save(frame) {
            const current = await this.read(frame.path);
            if (current?.content === frame.content) return {content: current.content, version: current.version, conflict: false};
            if ((current?.version || '') !== (frame.version || '')) return this.preserveConflict(frame);
            await this.writeContent(frame.path, frame.content);
            return {content: frame.content, version: await this.version(frame.content), conflict: false};
        }

        async preserveConflict(frame) {
            const filename = frame.path.split('/').pop().replace(/\.md$/i, '');
            const digest = await this.version(frame.path + '\0' + frame.content);
            const stem = '/Conflicts/' + filename + ' (browser ' + digest.slice(0, 12) + ')';
            for (let suffix = 0; ; suffix++) {
                const path = stem + (suffix ? ' ' + suffix : '') + '.md';
                const existing = await this.read(path);
                if (existing && existing.content !== frame.content) continue;
                if (!existing) await this.writeContent(path, frame.content);
                return {content: frame.content, version: await this.version(frame.content), conflict: true, recoveryPath: path};
            }
        }

        async move(frame, destination, {destinationSaved = async () => {}} = {}) {
            const source = await this.read(frame.path);
            let target = await this.read(destination);
            if (!source && target?.content === frame.content) {
                return {content: target.content, version: target.version, conflict: false};
            }
            if (!source || source.version !== frame.version || (target && target.content !== frame.content)) {
                return this.preserveConflict(frame);
            }
            if (!target) await this.writeContent(destination, frame.content);
            target = await this.read(destination);
            if (target?.content !== frame.content) throw new StorageError('Move destination changed; source retained');
            await destinationSaved();
            const checked = await this.read(frame.path);
            if (checked && checked.version !== frame.version) return {...target, conflict: true, recoveryPath: destination};
            if (checked) await this.removeFile(frame.path);
            return {content: target.content, version: target.version, conflict: false};
        }

        async remove(frame) {
            const current = await this.read(frame.path);
            if (!current) return {conflict: false};
            if (current.version !== frame.version) return {conflict: true};
            await this.removeFile(frame.path);
            return {conflict: false};
        }
    }

    return {ServerNoteStorage, NativeNoteStorage, StorageError, contentVersion};
});
