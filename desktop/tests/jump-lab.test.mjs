import assert from 'node:assert/strict';
import test from 'node:test';
import { chromium } from 'playwright';
import { createServer } from 'vite';

test('ART-J dev viewer loads decoded local frames for each look', async () => {
  const server = await createServer({ configFile: 'vite.config.ts', server: { port: 0, strictPort: false } });
  await server.listen();
  let browser;
  try {
    browser = await chromium.launch({ channel: 'msedge', headless: true });
    const page = await browser.newPage();
    await page.goto(`${server.resolvedUrls.local[0]}?jump-lab`);
    const select = page.getByLabel('Облик');
    for (const [look, height] of [['storm', 960], ['yoruichi', 960], ['yoruichi_cat', 736]]) {
      await select.selectOption(look);
      await page.waitForFunction((id) => document.querySelector('.stage img')?.getAttribute('src')?.includes(`/looks/${id}/`), look);
      const slider = page.getByLabel(/^Кадр/);
      await slider.fill('1');
      await page.waitForFunction(() => document.querySelector('.stage img')?.getAttribute('src')?.includes('/j_01.png'));
      const image = page.locator('.stage img');
      const dimensions = await image.evaluate(async (node) => { await node.decode(); return [node.naturalWidth, node.naturalHeight]; });
      assert.deepEqual(dimensions, [512, height]);
    }
  } finally {
    await browser?.close();
    await server.close();
  }
});
