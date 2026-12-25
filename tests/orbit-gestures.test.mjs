import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import puppeteer from 'puppeteer-core';

const executablePath = process.env.CHROME_PATH || '/usr/bin/google-chrome';
const moduleUrl = source => 'data:text/javascript;base64,' + Buffer.from(source).toString('base64');
const near = (a, b) => assert.ok(Math.abs(a - b) < 0.5, a + ' should be close to ' + b);

test('navigator Ctrl+drag matches right-drag and touch can orbit, pinch and twist in one gesture', {
  skip: !fs.existsSync(executablePath) && 'Set CHROME_PATH to run the browser check',
}, async t => {
  const browser = await puppeteer.launch({ executablePath, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.setViewport({ width: 900, height: 700, hasTouch: true });
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.setContent('<section class="journal-orbit"><canvas></canvas><header></header><div class="orbit-tools"></div><footer></footer></section>');
  await page.addStyleTag({ path: 'app/client/journal-orbit.css' });
  const layout = moduleUrl(fs.readFileSync('app/client/orbit-layout.mjs', 'utf8'));
  const scene = moduleUrl(fs.readFileSync('app/client/orbit-scene.mjs', 'utf8').replace('./orbit-layout.mjs', layout));
  await page.evaluate(async (layout, scene) => {
    const { makeGraph } = await import(layout);
    const { mountOrbit } = await import(scene);
    window.graph = makeGraph([{ id: 'a', links: ['b'] }, { id: 'b', links: [] }], {
      positions: [[0, 0, 0, 0], [100, 0, 80, 0]],
      groups: [['Test', 0, 0, 0, 120, 100, 0, '#779ff0', 2]],
    });
    window.chosen = [];
    window.view = mountOrbit(document.querySelector('section'), graph, id => chosen.push(id), () => {});
  }, layout, scene);
  const read = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => {
    const [a, b] = graph.nodes;
    resolve({ x: a.u, y: a.v, dx: b.u - a.u, dy: b.v - a.v, depth: b.zp });
  }))));
  const reset = () => page.evaluate(() => view.fit());
  const drag = async button => {
    await page.mouse.move(300, 300);
    await page.mouse.down({ button });
    await page.mouse.move(360, 330);
    await page.mouse.up({ button });
    return read();
  };
  const initial = await read();
  const pan = await drag('left');
  near(pan.x, initial.x + 60);
  near(pan.y, initial.y + 30);
  await reset();
  const orbit = await drag('right');
  assert.ok(Math.abs(orbit.depth - initial.depth) > 10);
  await reset();
  await page.keyboard.down('Control');
  assert.deepEqual(await drag('left'), orbit);
  await page.keyboard.up('Control');
  await reset();

  const session = await page.createCDPSession();
  const touch = (type, ...points) => session.send('Input.dispatchTouchEvent', {
    type, touchPoints: points.map(([x, y], id) => ({ id, x, y })),
  });
  await touch('touchStart', [240, 270], [440, 270]);
  await touch('touchMove', [300, 300], [500, 300]);
  const rotated = await read();
  near(rotated.depth, orbit.depth);
  near(rotated.dx, orbit.dx);
  await touch('touchMove', [250, 300], [550, 300]);
  const zoomed = await read();
  near(zoomed.dx, orbit.dx * 1.5);
  near(zoomed.x, 400 + (orbit.x - 400) * 1.5);
  await touch('touchMove', [400, 200], [400, 400]);
  await touch('touchEnd');
  const twisted = await read();
  near(twisted.dx, -orbit.dy);
  near(twisted.dy, orbit.dx);
  near(twisted.x, 400 - (orbit.y - 300));
  near(twisted.y, 300 + (orbit.x - 400));
  assert.deepEqual(await page.evaluate(() => chosen), []);
  await page.touchscreen.tap(twisted.x + twisted.dx, twisted.y + twisted.dy);
  assert.deepEqual(await page.evaluate(() => chosen), ['b']);
  await reset();
  assert.deepEqual(await read(), initial);
  assert.deepEqual(errors, []);
});
