/** Regenerates the README screenshots. Run with SCREENSHOTS=1 (skipped otherwise). */
import { expect, test, type Page } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

const out = (name: string) => path.resolve(import.meta.dirname, '../docs/screenshots', name);
test.skip(!process.env.SCREENSHOTS, 'set SCREENSHOTS=1 to regenerate docs/screenshots');

async function ready(page: Page, hash: string) {
  await page.goto(`/#${hash}`);
  await expect(page.locator('.card').first()).toBeVisible();
  await expect(page.locator('.filterbar')).toContainText(/epoch \d+/);
  await page.waitForTimeout(800);
}

test('dashboard, light', async ({ page }) => {
  await ready(page, 'sample=sensors.csv&join=stations.csv');
  await page.screenshot({ path: out('dashboard.png') });
});

test('linked selection', async ({ page }) => {
  await ready(page, 'sample=sensors.csv&join=stations.csv');
  await page.locator('.panel-bar .pickable').first().click();
  await page.locator('.panel-bar .pickable').nth(2).click({ modifiers: ['Shift'] });
  await expect(page.locator('.filterbar .chip')).toBeVisible();
  await page.waitForTimeout(800);
  await page.screenshot({ path: out('linked-selection.png') });
});

test('dashboard, dark', async ({ browser }) => {
  const ctx = await browser.newContext({ colorScheme: 'dark', viewport: { width: 1440, height: 1000 } });
  const page = await ctx.newPage();
  await ready(page, 'sample=sensors.csv&join=stations.csv&tab=formulas');
  await page.screenshot({ path: out('dashboard-dark.png') });
  await ctx.close();
});

test('import review', async ({ page }) => {
  await page.goto('/');
  await expect(page.locator('.sample').first()).toBeEnabled();
  await page.locator('header.top input[type=file]').setInputFiles(path.resolve(import.meta.dirname, '../fixtures/sensors-dirty.csv'));
  await expect(page.getByText('Check the schema for sensors-dirty.csv')).toBeVisible();
  await page.screenshot({ path: out('import-review.png') });
});

test('diagnostics', async ({ page }) => {
  await ready(page, 'sample=sales.csv&tab=diagnostics');
  await page.screenshot({ path: out('diagnostics.png') });
});

test('static report', async ({ page }) => {
  const html = await readFile(path.resolve(import.meta.dirname, '../demo-output/report.html'), 'utf8');
  await page.setContent(html);
  await page.screenshot({ path: out('report.png') });
});
