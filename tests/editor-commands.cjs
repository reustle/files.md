const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');

module.exports = async function verifySlashCommands(page, notes) {
    await page.evaluate(async () => {
        clearInterval(window.saver);
        await write('/Slash commands.md', '');
        await syncLocalNotes();
        await openFile('/Slash commands.md');
    });
    const reset = async (body = '', cursor) => {
        await page.evaluate(({body, cursor}) => {
            currentEditor.closeHint();
            currentEditor.setValue('# Slash commands\n' + body);
            currentEditor.setCursor(cursor || {line: 1, ch: body.length});
            currentEditor.clearHistory();
            currentEditor.focus();
        }, {body, cursor});
    };
    const parent = '- [ ] Parent\n  - [x] Child';
    const sibling = '- [ ] Next';
    await reset(parent + '\n' + sibling, {line: 1, ch: 6});
    await page.keyboard.press('Control+Shift+ArrowDown');
    assert.equal(await page.evaluate(() => currentEditor.getValue()), '# Slash commands\n' + sibling + '\n' + parent);
    assert.deepEqual(await page.evaluate(() => currentEditor.getCursor()), {line: 2, ch: 6});
    await page.keyboard.press('Control+Shift+ArrowUp');
    assert.equal(await page.evaluate(() => currentEditor.getLine(1)), '- [ ] Parent');
    await page.keyboard.press('Control+z');
    await page.evaluate(async () => { await syncCurrentFile(); await syncFilesWithServer(); });
    assert.equal(await fs.readFile(path.join(notes, 'Slash commands.md'), 'utf8'), sibling + '\n' + parent);

    const menu = page.locator('.CodeMirror-hints');
    const table = '|  |  |  |\n| --- | --- | --- |\n|  |  |  |\n|  |  |  |';
    await reset();
    await page.keyboard.type('/');
    await menu.waitFor({state: 'visible'});
    assert.match(await menu.innerText(), /Table/);
    await page.keyboard.type('ta');
    await page.waitForFunction(() => currentEditor.state.completionActive?.data?.to.ch === 3);
    await page.keyboard.type('x');
    await menu.waitFor({state: 'hidden'});
    await page.keyboard.press('Backspace');
    await menu.waitFor({state: 'visible'});
    await page.keyboard.type('ble');
    await page.waitForFunction(() => currentEditor.state.completionActive?.data?.to.ch === 6);
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Enter');
    await menu.waitFor({state: 'hidden'});
    assert.equal(await page.evaluate(() => currentEditor.getValue()), '# Slash commands\n' + table);
    assert.deepEqual(await page.evaluate(() => currentEditor.getCursor()), {line: 1, ch: 2});
    assert.equal(await page.locator('.HyperMD-table-row-0 .hmd-table-column:not(.hmd-table-column-dummy)').count(), 3);

    await page.keyboard.press('Control+z');
    assert.equal(await page.evaluate(() => currentEditor.getLine(1)), '/table', 'One undo restores the command');
    await page.evaluate(() => currentEditor.redo());
    await page.keyboard.type('Name');
    await page.keyboard.press('Tab');
    await page.keyboard.type('Count');
    await page.keyboard.press('Enter');
    await page.keyboard.type('2');
    assert.match(await page.evaluate(() => currentEditor.getLine(1)), /\| Name\s*\| Count\s*\|/);
    assert.match(await page.evaluate(() => currentEditor.getLine(3)), /^\|\s*\| 2\s*\|/);
    await page.evaluate(async () => { await syncCurrentFile(); await syncFilesWithServer(); });
    assert.equal(await fs.readFile(path.join(notes, 'Slash commands.md'), 'utf8'),
        await page.evaluate(() => currentEditor.getValue().split('\n').slice(1).join('\n')));

    await reset();
    await page.keyboard.type('/ta');
    await menu.waitFor({state: 'visible'});
    await page.keyboard.press('Escape');
    await menu.waitFor({state: 'hidden'});
    await page.keyboard.type('ble');
    assert.equal(await menu.count(), 0, 'Dismissed menu must not reopen while typing');
    await page.keyboard.press('Enter');
    assert.equal(await page.evaluate(() => currentEditor.getValue()), '# Slash commands\n/table\n');

    await reset();
    await page.keyboard.type('/table');
    await page.waitForFunction(() => currentEditor.state.completionActive?.data?.to.ch === 6);
    await page.keyboard.press('Tab');
    await menu.waitFor({state: 'hidden'});
    assert.ok((await page.evaluate(() => currentEditor.getValue())).includes('/table'), 'Tab must not insert the command');

    for (const [body, cursor] of [
        ['', {line: 0, ch: 16}],
        ['https:', {line: 1, ch: 6}],
        ['Some text ', {line: 1, ch: 10}],
        ['`', {line: 1, ch: 1}],
        ['```\n\n```', {line: 2, ch: 0}],
        ['~~~\n\n~~~', {line: 2, ch: 0}],
        ['    ', {line: 1, ch: 4}],
        ['existing text', {line: 1, ch: 0}],
    ]) {
        await reset(body, cursor);
        await page.keyboard.type('/table');
        assert.equal(await menu.count(), 0, `Unexpected slash menu in ${JSON.stringify({body, cursor})}`);
    }

    await reset('Before\n\nAfter', {line: 2, ch: 0});
    await page.keyboard.type('/table');
    await page.waitForFunction(() => currentEditor.state.completionActive?.data?.to.ch === 6);
    await page.keyboard.press('Enter');
    assert.equal(await page.evaluate(() => currentEditor.getValue()), '# Slash commands\nBefore\n\n' + table + '\n\nAfter');
    await page.evaluate(async () => { await syncCurrentFile(); await openFile('/Help.md'); });
};
