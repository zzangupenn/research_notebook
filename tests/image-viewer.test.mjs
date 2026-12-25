import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import puppeteer from 'puppeteer-core';

const executablePath = process.env.CHROME_PATH || '/usr/bin/google-chrome';
const near = (a, b) => assert.ok(Math.abs(a - b) < 1, a + ' should be close to ' + b);

test('enlarged images pan, zoom at the pointer or pinch midpoint, and dismiss only on a click', {
  skip: !fs.existsSync(executablePath) && 'Set CHROME_PATH to run the browser check',
}, async t => {
  const browser = await puppeteer.launch({ executablePath, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(4000);
  await page.setViewport({ width: 900, height: 650, hasTouch: true });
  await page.setContent('<main class="markdown-preview"><img alt="Fixture"></main>');
  await page.addStyleTag({ path: 'app/client/styles.css' });
  const source = fs.readFileSync('app/client/image-viewer.mjs', 'utf8');
  await page.addScriptTag({ type: 'module', content: source + `
    const root = document.querySelector('main');
    const image = root.querySelector('img');
    image.src = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="600" height="480"><rect width="600" height="480" fill="teal"/></svg>');
    mountImageViewer(root);
  ` });
  const viewer = '.entry-image-viewer[open]';
  const rect = () => page.$eval('.entry-image-viewer img', img => img.getBoundingClientRect().toJSON());
  await page.waitForSelector('.entry-image-trigger');
  await page.click('.entry-image-trigger');
  await page.waitForFunction(() => document.querySelector('dialog img')?.naturalWidth);
  const fit = await rect();
  const mouse = page.mouse;
  await mouse.move(240, 180);
  await mouse.down();
  await mouse.move(320, 210, { steps: 4 });
  await mouse.up();
  const panned = await rect();
  near(panned.x, fit.x + 80);
  near(panned.y, fit.y + 30);
  await mouse.wheel({ deltaY: -120 });
  await page.waitForFunction(w => document.querySelector('dialog img').width > w, {}, panned.width);
  const bigger = await rect();
  const ratio = bigger.width / panned.width;
  near(bigger.x, 320 - (320 - panned.x) * ratio);
  near(bigger.y, 210 - (210 - panned.y) * ratio);
  await mouse.wheel({ deltaY: 120 });
  await page.waitForFunction(w => document.querySelector('dialog img').width < w, {}, bigger.width);
  near((await rect()).width, fit.width);
  await page.click('[aria-label="Zoom in"]');
  near((await rect()).width, fit.width * 1.25);
  await page.click('[aria-label="Fit to window width"]');
  near((await rect()).x, fit.x);
  near((await rect()).y, fit.y);
  await mouse.click(300, 200);
  assert.equal(await page.$(viewer), null);

  await page.tap('.entry-image-trigger');
  await page.waitForSelector(viewer);
  const session = await page.createCDPSession();
  const touch = (type, ...points) => session.send('Input.dispatchTouchEvent', {
    type, touchPoints: points.map(([x, y], id) => ({ id, x, y })),
  });
  await touch('touchStart', [200, 200], [400, 200]);
  await touch('touchMove', [240, 230], [440, 230]);
  const moved = await rect();
  near(moved.x, fit.x + 40);
  near(moved.y, fit.y + 30);
  near(moved.width, fit.width);
  await touch('touchMove', [190, 230], [490, 230]);
  await touch('touchEnd');
  const pinched = await rect();
  near(pinched.width, fit.width * 1.5);
  near(pinched.x, 340 - (340 - moved.x) * 1.5);
  near(pinched.y, 230 - (230 - moved.y) * 1.5);
  await page.evaluate(() => {
    window.backgroundClicks = 0;
    document.querySelector('main').addEventListener('click', () => window.backgroundClicks++);
  });
  await page.touchscreen.tap(300, 200);
  await page.waitForSelector(viewer, { hidden: true, timeout: 2000 });
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.equal(await page.evaluate(() => window.backgroundClicks), 0);
  assert.equal(await page.$(viewer), null);
});
