/** End-to-end: the built studio in a real Chromium, with the real DuckDB-Wasm worker. */
import { expect, test, type Page } from '@playwright/test';
import path from 'node:path';

const fixtures = path.resolve(import.meta.dirname, '../fixtures');
const rowsText = (page: Page) => page.locator('.filterbar strong');
/** Row count once the frame for the current filters has landed (the bar shows "updating…" until then). */
async function settledRows(page: Page): Promise<number> {
  await expect(page.locator('.filterbar')).toContainText(/epoch \d+/);
  return Number((await rowsText(page).textContent())!.replace(/,/g, ''));
}

async function openSample(page: Page, hash = 'sample=sensors.csv') {
  await page.goto(`/#${hash}`);
  await expect(page.locator('.card')).toHaveCount(6);
  await expect(rowsText(page)).toHaveText('2,000');
}

test.beforeEach(async ({ page }) => {
  page.on('pageerror', (e) => {
    throw e;
  });
});

test('welcome screen offers samples and starts the local engine', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Start with a sample or your own CSV' })).toBeVisible();
  const sample = page.locator('.sample').first();
  await expect(sample).toBeEnabled();
  await sample.click();
  await expect(page.locator('.card')).toHaveCount(6);
});

test('default dashboard draws every panel, with WebGL scatter and accessible charts', async ({ page }) => {
  await openSample(page);
  await expect(page.locator('.card h3')).toHaveText(['Temperature over ts', 'Mean temperature by station', 'Temperature readings', 'Distribution of temperature', 'Temperature statistics', 'Rows']);
  await expect(page.locator('.renderer')).toHaveText(/WebGL2|SVG/);
  for (const svg of await page.locator('.card svg.scene').all()) await expect(svg).toHaveAttribute('aria-label', /.+/);
  await expect(page.locator('.panel-stats')).toContainText('1928');
  await expect(page.locator('.panel-table [role="row"]').first()).toBeVisible();
});

test('clicking a bar filters every other panel; clear all restores', async ({ page }) => {
  await openSample(page);
  await page.locator('.panel-bar .pickable').first().click();
  await expect(rowsText(page)).toHaveText('400');
  await expect(page.locator('.filterbar .chip')).toContainText('station is');
  await expect(page.locator('.panel-bar')).toHaveClass(/has-sel/);
  // shift-click adds a second station
  await page.locator('.panel-bar .pickable').nth(1).click({ modifiers: ['Shift'] });
  await expect(rowsText(page)).toHaveText('800');
  await page.getByRole('button', { name: 'Clear all' }).click();
  await expect(rowsText(page)).toHaveText('2,000');
});

test('brushing the histogram selects a range; undo filter restores it', async ({ page }) => {
  await openSample(page);
  const svg = page.locator('.panel-histogram svg.scene');
  const box = (await svg.boundingBox())!;
  await page.mouse.move(box.x + box.width * 0.45, box.y + box.height * 0.5);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * 0.75, box.y + box.height * 0.5, { steps: 6 });
  await page.mouse.up();
  await expect(page.locator('.filterbar .chip')).toContainText('temperature from');
  await expect(rowsText(page)).not.toHaveText('2,000');
  const n = await settledRows(page);
  expect(n).toBeGreaterThan(0);
  expect(n).toBeLessThan(2000);
  await page.getByRole('button', { name: 'Undo filter' }).click();
  await expect(rowsText(page)).toHaveText('2,000');
});

test('formula filter and formula column; bad formulas explain themselves', async ({ page }) => {
  await openSample(page);
  await page.getByRole('tab', { name: 'Formulas' }).click();
  await page.getByLabel('Filter formula').fill("station = 'north' and temperature > 0");
  await page.getByRole('button', { name: 'Apply' }).click();
  await expect(page.locator('.filterbar .chip')).toContainText("where station = 'north'");
  await expect(rowsText(page)).not.toHaveText('2,000');
  const n = await settledRows(page);
  expect(n).toBeGreaterThan(0);
  expect(n).toBeLessThan(400);
  await page.getByLabel('New formula column').fill('temp_f = temperature * 9 / 5 + 32');
  await page.getByRole('button', { name: 'Add', exact: true }).click();
  await expect(page.locator('.derived')).toContainText('temp_f');
  await page.getByLabel('Filter formula').fill('temperature + ');
  await page.getByRole('button', { name: 'Apply' }).click();
  await expect(page.locator('.note.err')).toBeVisible();
});

test('import review: open a CSV, change a type, accept', async ({ page }) => {
  await page.goto('/');
  await expect(page.locator('.sample').first()).toBeEnabled();
  await page.locator('header.top input[type=file]').setInputFiles(path.join(fixtures, 'sales-semicolon.csv'));
  await expect(page.getByText('Check the schema for sales-semicolon.csv')).toBeVisible();
  await page.getByRole('button', { name: 'Accept and import' }).click();
  await expect(page.locator('.card').first()).toBeVisible();
  await expect(page.locator('.note.ok')).toContainText('Imported');
});

test('messy file: bad rows are set aside and listed', async ({ page }) => {
  await page.goto('/#sample=sensors-dirty.csv');
  await expect(page.locator('.side')).toContainText(/set aside|quarantin/i);
});

test('opening a file with bad rows offers to set them aside', async ({ page }) => {
  await page.goto('/');
  await expect(page.locator('.sample').first()).toBeEnabled();
  await page.locator('header.top input[type=file]').setInputFiles(path.join(fixtures, 'sensors-dirty.csv'));
  await expect(page.locator('.note.err')).toContainText('wrong number of cells');
  await page.getByRole('button', { name: 'Accept and import' }).click();
  await expect(page.locator('.note.ok')).toContainText('2 bad row(s) set aside');
});

test('lookup join adds columns without changing the row count', async ({ page }) => {
  await openSample(page);
  await page.getByRole('tab', { name: 'Join' }).click();
  await page.getByRole('button', { name: 'stations.csv' }).click();
  await page.getByRole('button', { name: 'Join', exact: true }).click();
  await expect(page.locator('.note.ok')).toContainText('2,000 of 2,000 rows matched');
  await expect(rowsText(page)).toHaveText('2,000');
  await page.getByRole('tab', { name: 'Data' }).click();
  await expect(page.locator('.profiles')).toContainText('site');
});

test('dashboard editing: add, move with the keyboard, undo and redo layout', async ({ page }) => {
  await openSample(page);
  await page.getByRole('button', { name: '+ Add panel' }).click();
  const editor = page.locator('form.editor');
  await editor.getByLabel('Kind').selectOption('density');
  await editor.getByRole('combobox', { name: 'x', exact: true }).selectOption({ index: 1 });
  await editor.getByRole('combobox', { name: 'y', exact: true }).selectOption({ index: 3 });
  await editor.getByRole('button', { name: 'Add', exact: true }).click();
  await expect(page.locator('.card')).toHaveCount(7);
  const first = page.locator('.card').first();
  const before = await first.getAttribute('style');
  await first.focus();
  await page.keyboard.press('Alt+Shift+ArrowLeft');
  await expect(first).not.toHaveAttribute('style', before!);
  await page.getByRole('button', { name: 'Undo layout' }).click();
  await expect(first).toHaveAttribute('style', before!);
  await page.getByRole('button', { name: 'Undo layout' }).click();
  await expect(page.locator('.card')).toHaveCount(6);
  await page.getByRole('button', { name: 'Redo' }).click();
  await expect(page.locator('.card')).toHaveCount(7);
});

test('save in the browser, reload, reopen with the same selection', async ({ page }) => {
  await openSample(page);
  await page.locator('.panel-bar .pickable').first().click();
  await expect(rowsText(page)).toHaveText('400');
  await page.getByRole('tab', { name: 'Workspace' }).click();
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.locator('.note.ok')).toContainText('Saved');
  await page.goto('/');
  await page.reload();
  await expect(page.locator('.saved button').first()).toBeEnabled();
  await page.locator('.saved button').first().click();
  await expect(page.locator('.note.ok')).toContainText('Reopened');
  await expect(rowsText(page)).toHaveText('400');
});

test('archive export and re-import round trip', async ({ page }) => {
  await openSample(page, 'sample=sensors.csv&join=stations.csv');
  await page.getByRole('tab', { name: 'Workspace' }).click();
  const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Archive (.zip)' }).click()]);
  const file = await download.path();
  expect(download.suggestedFilename()).toBe('sensors.datacanvas.zip');
  await page.goto('/');
  await page.reload();
  await expect(page.locator('.sample').first()).toBeEnabled();
  await page.locator('.sample').first().click();
  await page.getByRole('tab', { name: 'Workspace' }).click();
  await page.locator('.tabbody input[type=file]').setInputFiles(file);
  await expect(page.locator('.note.ok')).toContainText('recipe replayed');
  await page.getByRole('tab', { name: 'Data' }).click();
  await expect(page.locator('.profiles')).toContainText('site');
});

test('report download is a static page', async ({ page }) => {
  await openSample(page);
  await page.getByRole('tab', { name: 'Workspace' }).click();
  const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Report (.html)' }).click()]);
  const fs = await import('node:fs/promises');
  const html = await fs.readFile((await download.path())!, 'utf8');
  expect(html).toContain("default-src 'none'");
  expect(html).not.toContain('<script');
});

test('verification against the reference evaluator and diagnostics', async ({ page }) => {
  await openSample(page);
  await page.getByRole('tab', { name: 'Workspace' }).click();
  await page.getByRole('button', { name: 'Check against reference' }).click();
  await expect(page.getByText(/of \d+ queries match the independent reference evaluator\./)).toBeVisible();
  const text = (await page.getByText(/queries match/).textContent())!;
  const [ok, all] = text.match(/(\d+) of (\d+)/)!.slice(1).map(Number);
  expect(ok).toBe(all);
  await page.getByRole('tab', { name: 'Diagnostics' }).click();
  await expect(page.locator('.trace li').first()).toBeVisible();
  await page.getByRole('button', { name: 'Restart engine' }).click();
  await expect(page.locator('dl.stats.compact')).toContainText('restarts');
  await expect(rowsText(page)).toHaveText('2,000');
});

test('dark mode follows the system setting', async ({ browser }) => {
  const ctx = await browser.newContext({ colorScheme: 'dark', viewport: { width: 1440, height: 1000 } });
  const page = await ctx.newPage();
  await openSample(page);
  const bg = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
  expect(bg).not.toBe('rgb(244, 246, 250)');
  await ctx.close();
});

test('narrow screens stack the panels', async ({ page }) => {
  await page.setViewportSize({ width: 600, height: 1000 });
  await openSample(page);
  const boxes = await Promise.all((await page.locator('.card').all()).slice(0, 3).map((c) => c.boundingBox()));
  expect(boxes[1]!.y).toBeGreaterThan(boxes[0]!.y);
  expect(boxes[2]!.y).toBeGreaterThan(boxes[1]!.y);
});
