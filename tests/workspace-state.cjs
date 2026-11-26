// Fault-injection checks must own their I/O gate. Stop background producers
// and drain the mutation queue before replacing a filesystem or network call.
async function pauseBackgroundSync(page) {
    await page.evaluate(() => {
        clearInterval(window.saver);
        clearInterval(localSyncTimer);
        Object.defineProperty(document, 'visibilityState', {configurable: true, get: () => 'hidden'});
        document.dispatchEvent(new Event('visibilitychange'));
    });
    await page.evaluate(() => getNoteWorkspace().coordinator.idle());
    await page.waitForFunction(() => !isSyncingFiles && !isSaving && !isMessingWithCurrentEditor);
}

async function resumeBackgroundSync(page) {
    await page.reload();
    await page.waitForFunction(() => localSyncTimer && canModifyWorkspace() && !isSyncingFiles && !isMessingWithCurrentEditor);
}

module.exports = {pauseBackgroundSync, resumeBackgroundSync};
