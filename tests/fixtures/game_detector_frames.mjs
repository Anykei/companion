import { createRequire } from 'node:module';
import { writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('../..', import.meta.url));
const { chromium } = createRequire(resolve(root, 'desktop/package.json'))('playwright');
const stand = process.argv[2] ?? resolve(root, 'tests/fixtures/Match_Window_0.3.8.html');
const browser = await chromium.launch({ channel: process.env.COMPANION_TEST_BROWSER || undefined });
const labels = {
  blank: 'clear', win: 'win', loss: 'loss', outside: 'clear',
  invalid: 'unknown', menu: 'unknown', dim: 'unknown', black: 'unknown',
};

async function capture(page, widths, states) {
  const frames = [];
  for (const width of widths) {
    await page.setViewportSize({ width, height: 820 });
    for (const state of states) {
      await page.locator(`[data-code="${state}"]`).click();
      const png = await page.locator('#roi').screenshot();
      frames.push({ label: labels[state], state, viewport: width, width: png.readUInt32BE(16),
        height: png.readUInt32BE(20), png: png.toString('base64') });
    }
  }
  return frames;
}

async function adversarial(page) {
  const frames = [];
  for (const text of ['ПОБЕДА!', 'ПОБЕДО', 'ПОБЕДУ', 'ПОБЕД', 'В БОЯ', 'В БОК', 'ПОРАЖЕНИЯ', 'ПОРАЖЕНИЕ?', 'ПОБЕДА ПОРАЖЕНИЕ']) {
    await page.locator('#caption').evaluate((caption, value) => { caption.textContent = value; }, text);
    const png = await page.locator('#roi').screenshot();
    frames.push({ label: 'unknown', state: text, viewport: 1170, width: png.readUInt32BE(16),
      height: png.readUInt32BE(20), png: png.toString('base64') });
  }
  return frames;
}

async function save(page, frames, path) {
  const width = Math.max(...frames.map((frame) => frame.width));
  const height = frames.reduce((sum, frame) => sum + frame.height, 0);
  const encoded = await page.evaluate(async ({ frames, width, height }) => {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext('2d');
    let row = 0;
    for (const frame of frames) {
      const image = new Image();
      image.src = 'data:image/png;base64,' + frame.png;
      await image.decode();
      context.drawImage(image, 0, row);
      row += frame.height;
    }
    return canvas.toDataURL('image/png').split(',')[1];
  }, { frames, width, height });
  let row = 0;
  const index = frames.map(({ label, state, viewport, width, height }) => {
    const entry = { label, state, viewport, y: row, width, height };
    row += height;
    return entry;
  });
  await writeFile(path + '.json', JSON.stringify(index, null, 2) + '\n');
  await writeFile(path + '.png', Buffer.from(encoded, 'base64'));
}

try {
  const page = await browser.newPage();
  await page.goto(pathToFileURL(resolve(stand)).href);
  await save(page, await capture(page, [545, 1170], ['blank', 'win', 'loss']),
    resolve(root, 'desktop/src-tauri/resources/game_detector/reference'));
  await save(page, await capture(page, [1440, 1024, 760, 390], Object.keys(labels)),
    resolve(root, 'tests/fixtures/game_detector_samples'));
  await page.setViewportSize({ width: 1170, height: 820 });
  await page.locator('[data-code="win"]').click();
  const beyond = await adversarial(page);
  for (const zoom of [1.25, 1.5]) {
    const scaled = await browser.newPage({ deviceScaleFactor: zoom });
    await scaled.goto(pathToFileURL(resolve(stand)).href);
    beyond.push(...await capture(scaled, [612], ['blank', 'win', 'loss', 'invalid', 'dim']));
    await scaled.close();
  }
  await save(page, beyond, resolve(root, 'tests/fixtures/game_detector_extra'));
} finally {
  await browser.close();
}
