import { createRequire } from 'node:module';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';

const root = fileURLToPath(new URL('../..', import.meta.url));
const stand = resolve(root, 'tests/fixtures/game_auto_scene.html');
const output = resolve(process.argv[2] ?? resolve(root, 'artifacts/game-auto-frames'));
const { chromium } = createRequire(resolve(root, 'desktop/package.json'))('playwright');
const browser = await chromium.launch({ channel: process.env.COMPANION_TEST_BROWSER || undefined });
const scenes = ['live','win','loss','live','unknown','unknown','unknown','unknown','win','unknown','unknown','unknown'];
const sizes = [[1280,720],[1920,1080],[2560,1080]];

async function writeReference(page) {
  const references = [];
  for (const [width, height] of [[680,430],[1440,860],[1560,910]]) {
    await page.setViewportSize({ width, height });
    for (const [kind, text, element] of [
      ['quick','БЫСТРЫЙ МАТЧ','small'],
      ['in_battle','В БОЮ','strong'],
      ['results','ИТОГИ БОЯ','small'],
      ['win','ПОБЕДА','strong'],
      ['loss','ПОРАЖЕНИЕ','strong'],
      ['replay','ПОВТОР','flag'],
      ['observer','НАБЛЮДАТЕЛЬ','flag'],
      ['lobby','АНГАР','small'],
      ['queue','ОЧЕРЕДЬ','strong'],
      ['preparation','ПОДГОТОВКА','small'],
      ['enter_battle','ВХОД В БОЙ','strong'],
    ]) {
      await page.evaluate(({ text, element }) => {
        draw(0, 0);
        document.querySelector(element === 'flag' ? '#flag' : '#banner ' + element).textContent = text;
      }, { text, element });
      const png = await page.locator(element === 'flag' ? '#flag' : '#banner ' + element).screenshot();
      references.push({ kind, width: png.readUInt32BE(16), height: png.readUInt32BE(20), png: png.toString('base64') });
    }
  }
  const width = Math.max(...references.map(({ width }) => width));
  const height = references.reduce((total, row) => total + row.height, 0);
  const sheet = await page.evaluate(async ({ references, width, height }) => {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext('2d');
    let y = 0;
    for (const reference of references) {
      const image = new Image();
      image.src = 'data:image/png;base64,' + reference.png;
      await image.decode();
      context.drawImage(image, 0, y);
      y += reference.height;
    }
    return canvas.toDataURL('image/png').split(',')[1];
  }, { references, width, height });
  let y = 0;
  const index = references.map(({ kind, width, height }) => {
    const row = { kind, width, height, y };
    y += height;
    return row;
  });
  const base = resolve(root, 'desktop/src-tauri/resources/game_detector/auto-reference');
  await writeFile(base + '.json', JSON.stringify(index, null, 2) + '\n');
  await writeFile(base + '.png', Buffer.from(sheet, 'base64'));
}

async function capture(page, size, layout, rows, prefix, change) {
  const [width, height] = size;
  await page.setViewportSize({ width, height });
  const density = await page.evaluate(() => devicePixelRatio);
  for (const [index, expected] of scenes.entries()) {
    await page.evaluate(([scene, location]) => draw(scene, location), [index, layout]);
    if (change) await change(page);
    const file = `${prefix}-${index + 1}.png`;
    await page.screenshot({ path: resolve(output, file) });
    const box = expected === 'unknown' ? null : await page.locator('#banner strong').boundingBox();
    const rectangle = box && physical(box, density);
    assert.ok(expected === 'unknown' || rectangle);
    rows.push({ width, height, index, expected, file, rectangle });
  }
}

function physical(box, density) {
  const { x, y, width, height } = box;
  return { x: x * density, y: y * density, width: width * density, height: height * density };
}

async function boundaries(page, rows) {
  const [width, height] = [1350, 770];
  await page.setViewportSize({ width, height });
  for (const [expected, header, value] of [
    ['menu', 'АНГАР', 'ОЧЕРЕДЬ'],
    ['start', 'ПОДГОТОВКА', 'ВХОД В БОЙ'],
    ['unknown', 'АНГАР', 'ВХОД В БОЙ'],
    ['unknown', 'ПОДГОТОВКА', 'ОЧЕРЕДЬ'],
  ]) {
    await page.evaluate(({ header, value }) => {
      draw(0, 1);
      panel(document.querySelector('#banner'), header, value);
    }, { header, value });
    const file = `boundary-${rows.length + 1}.png`;
    await page.screenshot({ path: resolve(output, file) });
    const rectangle = expected === 'unknown' ? null : await page.locator('#banner strong').boundingBox();
    rows.push({ width, height, expected, file, rectangle });
  }
}

try {
  await mkdir(output, { recursive: true });
  const page = await browser.newPage();
  const problems = [];
  page.on('pageerror', error => problems.push(String(error)));
  page.on('request', request => { if (/^https?:/.test(request.url())) problems.push(request.url()); });
  await page.goto(pathToFileURL(stand).href);
  if (process.argv.includes('--reference')) await writeReference(page);
  const rows = [];
  for (const [layout, size] of sizes.entries()) await capture(page, size, layout, rows, `case-${layout + 1}`);
  const shifted = async page => {
    await page.locator('#banner').evaluate(banner => {
      banner.style.left = '68%';
      banner.style.top = '61%';
      banner.style.fontSize = '6.2vh';
    });
  };
  await capture(page, [1440, 900], 0, rows, 'shifted', shifted);
  await boundaries(page, rows);
  await capture(page, [640, 360], 1, rows, 'small');
  const scaled = await browser.newPage({ deviceScaleFactor: 1.5 });
  await scaled.goto(pathToFileURL(stand).href);
  await capture(scaled, [1280,720], 2, rows, 'density');
  await scaled.close();
  await writeFile(resolve(output, 'index.json'), JSON.stringify(rows));
  assert.deepEqual(problems, []);
  console.log(`Rendered ${rows.length} full frames for pixel-only tests.`);
} finally {
  await browser.close();
}
