// The mutation lane and revision state machine are independent of the UI.
(function (root, factory) {
    const api = factory(typeof module === 'object' && module.exports ? require('./note-model.js') : root.NoteModel);
    if (typeof module === 'object' && module.exports) module.exports = api;
    else root.NoteCoordination = api;
})(globalThis, function (model) {
    'use strict';
    const {newID} = model;

    class WorkspaceCoordinator {
        constructor({id = newID, changed = () => {}} = {}) {
            this.id = id;
            this.changed = changed;
            this.notes = new Map();
            this.tail = Promise.resolve();
            this.active = null;
            this.pending = 0;
        }

        run(kind, work, token) {
            if (token) {
                if (token !== this.active) return Promise.reject(new Error('Invalid mutation token'));
                return Promise.resolve().then(() => work(token));
            }
            this.pending++;
            const task = this.tail.then(async () => {
                const transaction = Object.freeze({kind, id: this.id()});
                this.active = transaction;
                try { return await work(transaction); }
                finally { this.active = null; this.pending--; this.changed(); }
            });
            // A failed operation must release the lane and allow a later retry.
            this.tail = task.catch(() => {});
            return task;
        }

        idle() { return this.tail; }

        edit(input) {
            const previous = this.notes.get(input.noteId);
            const old = previous?.frame;
            if (old && ['path', 'content', 'title', 'deleted'].every(key => old[key] === input[key])) {
                // Saving a rename changes the destination's baseline without
                // changing the user's revision. Keep that acknowledged version
                // for the next save of typing that arrived during the move.
                if (input.version !== undefined && old.version !== input.version) {
                    previous.frame = Object.freeze({...old, version: input.version});
                }
                return previous.frame;
            }
            const frame = Object.freeze({...input, revision: (old?.revision || 0) + 1, editId: this.id()});
            this.notes.set(frame.noteId, {frame, phase: 'dirty', error: null});
            this.changed();
            return frame;
        }

        restore(input) {
            if (!input.editId) return this.edit(input);
            const existing = this.notes.get(input.noteId);
            if (existing) return existing.frame;
            const frame = Object.freeze({...input});
            this.notes.set(frame.noteId, {frame, phase: 'dirty', error: null});
            return frame;
        }

        saving(frame) {
            const state = this.notes.get(frame.noteId);
            if (state?.frame.editId === frame.editId) state.phase = 'saving';
            this.changed();
        }

        acknowledge(frame, {version, conflict = false} = {}) {
            const state = this.notes.get(frame.noteId);
            if (!state) return false;
            if (!conflict && state.frame.path === frame.path && state.frame.version === frame.version) {
                state.frame = Object.freeze({...state.frame, version});
            }
            if (state.frame.editId !== frame.editId) {
                this.changed();
                return false;
            }
            state.phase = conflict ? 'conflicted' : 'synced';
            state.error = null;
            this.changed();
            return true;
        }

        failed(frame, error) {
            const state = this.notes.get(frame.noteId);
            if (state?.frame.editId === frame.editId) {
                state.phase = 'disconnected';
                state.error = error.message;
            }
            this.changed();
        }

        async save(storage, frame, token) {
            return this.run('save', async () => {
                this.saving(frame);
                try {
                    const result = await storage.save(frame);
                    const acknowledged = this.acknowledge(frame, result);
                    return {...result, acknowledged};
                } catch (error) { this.failed(frame, error); throw error; }
            }, token);
        }

        pendingNoteIds() {
            return new Set([...this.notes].filter(([, state]) => !['synced', 'conflicted'].includes(state.phase)).map(([id]) => id));
        }
    }

    return {WorkspaceCoordinator};
});
