// Serve the generated docs/ tree at a GitHub Pages project URL, with no API.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const http = require('node:http');
const path = require('node:path');
const os = require('node:os');
const {execFile} = require('node:child_process');
const {promisify} = require('node:util');
const {chromium, firefox} = require('playwright');

const exec = promisify(execFile);
const repo = path.resolve(__dirname, '..');
const docs = path.join(repo, 'docs');
const types = {'.html': 'text/html', '.js': 'application/javascript', '.css': 'text/css',
    '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon',
    '.woff2': 'font/woff2', '.woff': 'font/woff', '.webp': 'image/webp', '.jpg': 'image/jpeg'};

async function checkExporter() {
    await exec('python3', ['scripts/build-pages.py', '--check'], {cwd: repo});
    const output = await fs.mkdtemp(path.join(os.tmpdir(), 'files-md-pages-build-'));
    try {
        await fs.writeFile(path.join(output, 'guide.md'), 'Keep hand-written documentation');
        await exec('python3', ['scripts/build-pages.py', '--output', output], {cwd: repo});
        assert.equal(await fs.readFile(path.join(output, 'guide.md'), 'utf8'), 'Keep hand-written documentation');
        await exec('python3', ['scripts/build-pages.py', '--output', output, '--check'], {cwd: repo});
        await fs.appendFile(path.join(output, 'app.js'), '\n// stale generated file');
        await assert.rejects(exec('python3', ['scripts/build-pages.py', '--output', output, '--check'], {cwd: repo}));
        await exec('python3', ['scripts/build-pages.py', '--output', output], {cwd: repo});
        await exec('python3', ['scripts/build-pages.py', '--output', output, '--check'], {cwd: repo});
    } finally { await fs.rm(output, {recursive: true, force: true}); }
    console.log('PASS reproducible static export; documentation preserved; stale output detected');
}

async function checkBrowser(browserType, origin, requests) {
    const executablePath = browserType === chromium ? process.env.CHROMIUM_BIN : process.env.FIREFOX_BIN;
    const browser = await browserType.launch({headless: true, ...(executablePath ? {executablePath} : {})});
    let page;
    const errors = [], network = [];
    try {
        const context = await browser.newContext();
        await context.addInitScript(() => {
            // Old server preferences and token links cannot enable uploads.
            if (!['http:', 'https:'].includes(location.protocol)) return;
            localStorage.setItem('apiUrl', 'https://should-never-contact.invalid');
            localStorage.setItem('lastServerOk', String(Date.now()));
        });
        context.on('page', page => page.on('pageerror', error => errors.push(error.message)));
        context.on('request', request => network.push({url: request.url(), method: request.method()}));
        page = await context.newPage();
        const base = origin + '/files.md/';
        await page.goto(base + '?token=unused-static-token');
        await page.waitForFunction(() => currentEditor && !document.getElementById('notes-empty').hidden && !isMessingWithCurrentEditor);
        const initial = await page.evaluate(() => ({browserOnly: window.FILES_MD_BROWSER_ONLY,
            server: window.FILES_MD_LOCAL_SERVER, writable: canModifyWorkspace(), rememberedAuth: hasLastServerOk(),
            paths: collectFilePathsInDir('/'), notice: document.getElementById('connection-notice').textContent}));
        assert.equal(initial.browserOnly, true);
        assert.equal(initial.server, false);
        assert.equal(initial.writable, false);
        assert.equal(initial.rememberedAuth, false);
        assert.deepEqual(initial.paths, []);
        const manifest = await (await page.request.get(base + 'manifest.json')).json();
        assert.equal(new URL(manifest.start_url, base + 'manifest.json').href, base);
        assert.ok(manifest.icons.every(icon => new URL(icon.src, base).href.startsWith(base)));

        if (browserType === chromium) {
            await page.evaluate(async () => {
                const root = await navigator.storage.getDirectory();
                const legacy = await root.getDirectoryHandle('server-workspace-v2', {create: true});
                for (const folder of [root, legacy]) {
                    const writer = await (await folder.getFileHandle('Cached server note.md', {create: true})).createWritable();
                    await writer.write('Unrelated cached content');
                    await writer.close();
                }
            });
            await page.goto(base);
            await page.waitForFunction(() => currentEditor && !document.getElementById('notes-empty').hidden && !isMessingWithCurrentEditor);
            assert.deepEqual(await page.evaluate(() => collectFilePathsInDir('/')), [],
                'An unconnected static project cannot expose legacy server or root OPFS notes');
            await page.evaluate(async () => {
                await caches.open('unrelated-application-cache');
                clearInterval(window.saver);
                const root = await navigator.storage.getDirectory();
                const folder = await root.getDirectoryHandle('pages-native-fixture', {create: true});
                const writer = await (await folder.getFileHandle('Original.md', {create: true})).createWritable();
                await writer.write('Exact original body\n');
                await writer.close();
                window.showDirectoryPicker = async () => folder;
                await openDir();
                await openFile('/Original.md');
                currentEditor.setValue('#  Renamed  \nEdited without a server\n');
                await syncCurrentFile();
                if (currentEditor.path !== '/Renamed.md') throw new Error('Native title was not trimmed');
                if (await exists('/Original.md')) throw new Error('Native rename left its source');
                if (await read('/Renamed.md') !== 'Edited without a server\n') throw new Error('Native rename changed body bytes');
                const entries = [];
                for await (const name of folder.keys()) entries.push(name);
                if (entries.length !== 1 || entries[0] !== 'Renamed.md') throw new Error('Unexpected files in selected folder: ' + entries);
                await openFile('/Renamed.md', true, 'editor2-textarea');
                if (editor2.path === '/Renamed.md') throw new Error('Duplicate editable buffer for one note');
            });
            await page.goto(base);
            await page.waitForFunction(() => canModifyWorkspace() && currentEditor?.path === '/Renamed.md' && !isMessingWithCurrentEditor);
            await page.waitForFunction(() => !!navigator.serviceWorker.controller);
            const firstCache = await page.evaluate(async () => (await caches.keys()).find(name => name.startsWith('files-md:' + new URL('.', location.href).href + ':')));
            assert.ok(firstCache, 'Project worker caches its own assets');
            const keys = await page.evaluate(async name => (await (await caches.open(name)).keys()).map(request => request.url), firstCache);
            assert.ok(keys.length > 70, 'Offline install caches the application and fonts');
            assert.ok(keys.every(url => url.startsWith(base)), 'Precache stays under /files.md/');

            const second = await context.newPage();
            await second.goto(origin + '/another-project/');
            await second.waitForFunction(() => !document.getElementById('notes-empty').hidden && !!navigator.serviceWorker.controller);
            assert.equal(await second.evaluate(() => canModifyWorkspace()), false, 'Another project cannot auto-select this project’s folder');
            const cachesAfter = await second.evaluate(() => caches.keys());
            assert.ok(cachesAfter.includes(firstCache), 'Installing another project keeps the first cache');
            assert.ok(cachesAfter.includes('unrelated-application-cache'));
            await second.close();

            await context.setOffline(true);
            await page.reload({waitUntil: 'domcontentloaded'});
            await page.waitForFunction(() => canModifyWorkspace() && currentEditor?.path === '/Renamed.md' && !isMessingWithCurrentEditor);
            assert.equal(await page.evaluate(() => noteEditorContent(currentEditor)), 'Edited without a server\n');
            const saved = await page.evaluate(async () => {
                currentEditor.setValue('# Renamed\nSaved entirely offline');
                await syncCurrentFile();
                return read('/Renamed.md');
            });
            assert.equal(saved, 'Saved entirely offline');
            await context.setOffline(false);
        } else {
            assert.match(initial.notice, /cannot open folders directly/i);
            assert.equal(await page.locator('#connect-notes-folder').isVisible(), false);
            assert.equal(await page.locator('#new-file').isDisabled(), true);
        }
        assert.deepEqual(errors, []);
        assert.ok(network.every(request => request.method === 'GET' && new URL(request.url).origin === origin),
            'The browser-only build must make no API calls or cross-origin application requests');
        assert.ok(requests.every(request => request.status === 200), 'All requested static assets exist');
        console.log(`PASS ${browserType.name()} static /files.md/ build${browserType === chromium ? ': native save/rename/reload/offline and project isolation' : ': unsupported folder-picker guidance'}`);
    } catch (error) {
        console.error('Static browser failure:', {errors, missing: requests.filter(request => request.status !== 200),
            state: await page?.evaluate(() => ({url: location.href, api: API_URL, connection: getWorkspaceConnection(),
                folder: selectedDiskWorkspaceID(), path: currentEditor?.path, busy: isMessingWithCurrentEditor,
                notice: document.getElementById('connection-notice').textContent})).catch(() => null)});
        throw error;
    } finally { await browser.close(); }
}

(async () => {
    await checkExporter();
    const requests = [];
    const server = http.createServer(async (request, response) => {
        const pathname = decodeURIComponent(new URL(request.url, 'http://localhost').pathname);
        const prefix = ['/files.md/', '/another-project/'].find(prefix => pathname.startsWith(prefix));
        const relative = prefix && (pathname.slice(prefix.length) || 'index.html');
        const filename = relative && path.resolve(docs, relative);
        try {
            if (request.method !== 'GET' || !filename || !filename.startsWith(docs + path.sep)) throw new Error('Not a static asset');
            const content = await fs.readFile(filename);
            requests.push({path: pathname, status: 200});
            response.writeHead(200, {'Content-Type': types[path.extname(filename)] || 'application/octet-stream'});
            response.end(content);
        } catch {
            requests.push({path: pathname, status: 404});
            response.writeHead(404).end();
        }
    });
    await new Promise(resolve => server.listen(0, '0.0.0.0', resolve));
    try {
        const {address, port} = server.address();
        assert.equal(address, '0.0.0.0');
        const {stdout} = await exec('ss', ['-ltn']);
        assert.ok(stdout.includes('0.0.0.0:' + port));
        const origin = 'http://127.0.0.1:' + port;
        if (process.env.BROWSER !== 'firefox') await checkBrowser(chromium, origin, requests);
        if (process.env.BROWSER !== 'chromium') await checkBrowser(firefox, origin, requests);
    } finally {
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
    }
})().catch(error => { console.error(error); process.exitCode = 1; });
