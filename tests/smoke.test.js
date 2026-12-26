// Automated checks for the parts that have broken before. Run: npm test
// Uses playwright-core (already a dependency) with the installed Chrome, and Node's built-in test
// runner — no extra packages. Nothing here writes to the real database: every write to Supabase is
// intercepted and answered by the test, and the only real requests are anonymous reads.
const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright-core');

const ROOT = path.join(__dirname, '..', 'Prototype integration complete');
const ADMIN = '/SOC%20Admin%20Console%20v2.dc.html';
const ENTRY = '/User%20Entry%20Portal%20v2.dc.html';
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml' };

let server, base, browser, mockDownloads = new Map();

test.before(async () => {
  server = http.createServer((req, res) => {
    if (req.url.startsWith('/__mock_dl?')) {
      const u = new URL(req.url, 'http://127.0.0.1');
      const key = u.searchParams.get('pathname');
      const item = mockDownloads.get(key);
      if (!item) { res.writeHead(404); res.end('not found'); return; }
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Disposition': 'attachment; filename="' + item.name + '"'
      });
      res.end(item.buf);
      return;
    }
    const file = path.join(ROOT, decodeURIComponent(req.url.split('?')[0]));
    if (!file.startsWith(ROOT) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream' });
    fs.createReadStream(file).pipe(res);
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  base = 'http://127.0.0.1:' + server.address().port;
  browser = await chromium.launch({ channel: 'chrome', headless: true });
});

test.after(async () => {
  if (browser) await browser.close();
  if (server) server.close();
});

/* opens a page with every Supabase write answered by `writes` (default: success) and collects
   page errors; reads still go to the real project as the anonymous guest */
async function open(url, writes) {
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('console', m => { if (m.type() === 'error' && /logic class eval FAILED/.test(m.text())) errors.push(m.text()); });
  await page.route(/supabase\.co\/rest\/v1\//, (route) => {
    const r = route.request();
    if (r.method() === 'GET' || r.method() === 'HEAD') return route.continue();
    return (writes || ((rt) => rt.fulfill({ status: 201, contentType: 'application/json', body: '[]' })))(route);
  });
  await page.goto(base + url, { waitUntil: 'load' });
  await page.waitForFunction(() => window.SOCCore && window.SOCCore.ready, null, { timeout: 20000 });
  return { page, errors };
}

test('admin console loads without a logic or script error', async () => {
  const { page, errors } = await open(ADMIN);
  await page.waitForTimeout(2000);
  assert.deepStrictEqual(errors, []);
  await page.close();
});

test('entry portal loads without a logic or script error', async () => {
  const { page, errors } = await open(ENTRY);
  await page.waitForTimeout(2000);
  assert.deepStrictEqual(errors, []);
  assert.match(await page.textContent('body'), /บันทึกข้อมูล/);
  await page.close();
});

test('a failed save is kept on the device, logged, then re-sent once the network is back', async () => {
  let fail = true;
  const logged = [];
  const { page } = await open(ENTRY, (route) => {
    const url = route.request().url();
    if (/submit_failures/.test(url)) { logged.push(route.request().postData()); return route.fulfill({ status: 201, body: '' }); }
    if (/\/records/.test(url)) return fail ? route.fulfill({ status: 503, contentType: 'application/json', body: '{"message":"offline"}' })
      : route.fulfill({ status: 201, body: '' });
    return route.fulfill({ status: 201, body: '' });
  });
  await page.evaluate(() => { localStorage.clear(); });
  const res = await page.evaluate(async () => {
    const rec = window.SOCCore.addRecord('visitors', { visitor_date: '2026-01-01', visitor_name: 'TEST' });
    await rec._saved;
    return { pending: window.SOCCore.pendingCount() };
  });
  assert.strictEqual(res.pending, 1, 'failed record waits in the queue');
  await page.waitForTimeout(500);
  assert.ok(logged.length >= 1, 'failure written to submit_failures');
  fail = false;
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await page.waitForFunction(() => window.SOCCore.pendingCount() === 0, null, { timeout: 10000 });
  await page.close();
});

test('reading all records pages past the 1000-row cap', async () => {
  const page = await browser.newPage();
  const row = (i) => ({ id: 'id-' + i, module: 'visitors', report_date: '2026-01-01', submitted_at: '2026-01-01T00:00:00', data: {} });
  await page.route(/supabase\.co\/rest\/v1\/records/, (route) => {
    const r = route.request();
    if (r.method() !== 'GET') return route.fulfill({ status: 201, body: '' });
    const m = /offset=(\d+)/.exec(r.url()) || [0, 0];
    const range = r.headers()['range'] || '';
    const from = Number((/^(\d+)-/.exec(range) || [0, m[1]])[1]);
    const n = from === 0 ? 1000 : from === 1000 ? 41 : 0;
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(Array.from({ length: n }, (_, i) => row(from + i))) });
  });
  await page.goto(base + ADMIN, { waitUntil: 'load' });
  await page.waitForFunction(() => window.SOCCore && window.SOCCore.ready, null, { timeout: 20000 });
  const n = await page.evaluate(async () => { await window.SOCCore.ensureAll(); return window.SOCCore.allRecords().length; });
  assert.strictEqual(n, 1041);
  await page.close();
});

test('reading cctv_checks pages past the 400 and 1000-row caps so past months never vanish', async () => {
  const page = await browser.newPage();
  const chk = (i) => ({ id: 'c-' + i, check_date: '2026-01-04', nvr: 1, checker: 't', items: [], source: 'nvr_export', submitted_at: '2026-01-04T10:00:00Z' });
  await page.route(/supabase\.co\/rest\/v1\/cctv_checks/, (route) => {
    const r = route.request();
    if (r.method() !== 'GET') return route.fulfill({ status: 201, body: '' });
    const m = /offset=(\d+)/.exec(r.url()) || [0, 0];
    const range = r.headers()['range'] || '';
    const from = Number((/^(\d+)-/.exec(range) || [0, m[1]])[1]);
    const n = from === 0 ? 1000 : from === 1000 ? 25 : 0;
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(Array.from({ length: n }, (_, i) => chk(from + i))) });
  });
  await page.goto(base + ADMIN, { waitUntil: 'load' });
  await page.waitForFunction(() => window.SOCCore && window.SOCCore.ready, null, { timeout: 20000 });
  const res = await page.evaluate(() => window.SOCCore.cctvChecks());
  assert.strictEqual(res.error, '');
  assert.strictEqual(res.rows.length, 1025);
  await page.close();
});

test('an anonymous visitor cannot read stored records', async () => {
  const cfg = fs.readFileSync(path.join(ROOT, 'soc-config.js'), 'utf8');
  const url = (cfg.match(/https:\/\/[a-z0-9]+\.supabase\.co/) || [])[0];
  const key = (cfg.match(/eyJ[\w-]+\.[\w-]+\.[\w-]+|sb_publishable_[\w-]+/) || [])[0];
  assert.ok(url && key, 'soc-config.js has the project URL and anon key');
  for (const table of ['records', 'profiles', 'repair_jobs', 'cctv_checks', 'submit_failures', 'ms_forms_outbox']) {
    const r = await fetch(url + '/rest/v1/' + table + '?select=*&limit=1', { headers: { apikey: key } });
    const body = await r.json().catch(() => null);
    assert.ok(!Array.isArray(body) || body.length === 0, table + ' must not be readable without login');
  }
});

test('SOC Drop: upload -> live realtime sync -> download -> finish deletes file across two browsers', async () => {
  const dropApi = require('../api/drop.js');
  const room = String(Math.floor(100000 + Math.random() * 899999));
  const memBlobs = new Map(); /* pathname -> { pathname, size, uploadedAt, buf } */

  async function mockDropRoutes(page) {
    await page.route('**/api/drop', async (route) => {
      const body = route.request().postDataJSON() || {};
      const prefix = dropApi.roomPrefix(body.room);
      if (body.action === 'list') {
        const files = [];
        for (const item of memBlobs.values()) {
          if (!item.pathname.startsWith(prefix)) continue;
          const p = dropApi.parsePathname(item.pathname);
          files.push({
            id: p.id, pathname: item.pathname, name: p.name, size: item.size,
            uploadedAt: item.uploadedAt, expiresAt: item.uploadedAt + dropApi.EXPIRE_MS,
            uploader: p.uploader, note: p.note
          });
        }
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, room: body.room, files, totalBytes: files.reduce((s, f) => s + f.size, 0) }) });
      }
      if (body.action === 'upload-token') {
        const pathname = dropApi.buildPathname(prefix, body.filename, body.uploader, body.note);
        return route.fulfill({
          status: 200, contentType: 'application/json',
          body: JSON.stringify({ ok: true, clientToken: 'mock_tok', pathname, storeId: 'storeMock', apiUrl: base + '/__mock_blob', apiVersion: '13', access: 'private' })
        });
      }
      if (body.action === 'download-url') {
        return route.fulfill({
          status: 200, contentType: 'application/json',
          body: JSON.stringify({ ok: true, downloadUrl: base + '/__mock_dl?pathname=' + encodeURIComponent(body.pathname) })
        });
      }
      if (body.action === 'confirm-upload') {
        const p = dropApi.parsePathname(body.pathname);
        const now = Date.now();
        const file = {
          id: p.id, pathname: body.pathname, name: p.name, size: Number(body.size) || 0,
          uploadedAt: now, expiresAt: now + dropApi.EXPIRE_MS,
          uploader: p.uploader, note: p.note
        };
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, file }) });
      }
      if (body.action === 'finish') {
        memBlobs.delete(body.pathname);
        mockDownloads.delete(body.pathname);
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, deleted: 1 }) });
      }
      return route.fulfill({ status: 400, contentType: 'application/json', body: '{"error":"bad action"}' });
    });

    await page.route('**/__mock_blob/**', async (route) => {
      const url = new URL(route.request().url());
      const pathname = url.searchParams.get('pathname');
      const buf = route.request().postDataBuffer() || Buffer.alloc(0);
      const parsed = dropApi.parsePathname(pathname);
      memBlobs.set(pathname, { pathname, size: buf.length, uploadedAt: Date.now(), buf });
      mockDownloads.set(pathname, { name: parsed.name, buf });
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ url: 'mock://' + pathname, pathname }) });
    });
  }

  const ctxA = await browser.newContext();
  const ctxB = await browser.newContext();
  const pageA = await ctxA.newPage();
  const pageB = await ctxB.newPage();
  const errors = [];
  pageA.on('pageerror', e => errors.push('A: ' + e.message));
  pageB.on('pageerror', e => errors.push('B: ' + e.message));

  try {
    await Promise.all([mockDropRoutes(pageA), mockDropRoutes(pageB)]);
    await Promise.all([
      pageA.goto(base + '/drop.html?room=' + room, { waitUntil: 'load' }),
      pageB.goto(base + '/drop.html?room=' + room, { waitUntil: 'load' })
    ]);

    /* Wait until both tabs join the Realtime room */
    await pageA.waitForFunction(() => document.body.textContent.includes('ออนไลน์ 2 เครื่อง'), null, { timeout: 20000 });

    /* Page A uploads a file */
    const chooserP = pageA.waitForEvent('filechooser');
    await pageA.click('[data-sd="pick-files"]');
    const chooser = await chooserP;
    await chooser.setFiles({
      name: 'cctv-handover.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from('SOC Drop Vercel Blob handover payload 98765')
    });

    /* Page B automatically receives the new file card via Supabase Realtime without refreshing */
    await pageB.waitForSelector('[data-sd-file]', { timeout: 15000 });
    assert.match(await pageB.textContent('[data-sd-file]'), /cctv-handover\.txt/);

    /* Page B downloads the file and verifies exact content */
    const dlP = pageB.waitForEvent('download', { timeout: 15000 });
    await pageB.click('[data-sd="download"]');
    const dl = await dlP;
    assert.strictEqual(dl.suggestedFilename(), 'cctv-handover.txt');
    assert.strictEqual(fs.readFileSync(await dl.path(), 'utf8'), 'SOC Drop Vercel Blob handover payload 98765');

    /* Page B clicks "จบงาน (ดีดไฟล์ออก)" -> file is permanently deleted from store and vanishes on both pages */
    await pageB.click('[data-sd="finish"]');
    await pageB.waitForFunction(() => !document.querySelector('[data-sd-file]'), null, { timeout: 15000 });
    await pageA.waitForFunction(() => !document.querySelector('[data-sd-file]'), null, { timeout: 15000 });
    assert.strictEqual(memBlobs.size, 0, 'file must be permanently deleted after finishing job');

    /* WebRTC P2P direct transfer: Page A shares a 256 KB binary file via P2P -> Page B receives byte-for-byte */
    const p2pPayload = Buffer.alloc(256 * 1024);
    for (let i = 0; i < p2pPayload.length; i++) p2pPayload[i] = (i * 31 + 7) & 0xff;
    await pageB.evaluate(() => { try { delete window.showSaveFilePicker; } catch (_) {} });
    const p2pChooserP = pageA.waitForEvent('filechooser');
    await pageA.click('[data-sd="pick-p2p"]');
    const p2pChooser = await p2pChooserP;
    await p2pChooser.setFiles({
      name: 'large-cctv-clip.bin',
      mimeType: 'application/octet-stream',
      buffer: p2pPayload
    });
    await pageB.waitForSelector('[data-sd-p2p]', { timeout: 15000 });
    assert.match(await pageB.textContent('[data-sd-p2p]'), /large-cctv-clip\.bin/);
    const p2pDlP = pageB.waitForEvent('download', { timeout: 25000 });
    await pageB.click('[data-sd="p2p-recv"]');
    const p2pDl = await p2pDlP;
    assert.strictEqual(p2pDl.suggestedFilename(), 'large-cctv-clip.bin');
    const receivedBuf = fs.readFileSync(await p2pDl.path());
    assert.strictEqual(receivedBuf.length, p2pPayload.length);
    assert.strictEqual(Buffer.compare(receivedBuf, p2pPayload), 0);
    await pageA.click('[data-sd="p2p-remove"]');
    await pageB.waitForFunction(() => !document.querySelector('[data-sd-p2p]'), null, { timeout: 15000 });
    assert.strictEqual(memBlobs.size, 0, 'P2P transfer must not touch cloud storage');
    assert.deepStrictEqual(errors, []);
  } finally {
    await ctxA.close();
    await ctxB.close();
  }
});

test('Fire extinguisher form auto-prefixes tank number from floor and gates quick-fill behind passcode', async () => {
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  try {
    await page.goto(base + '/User%20Entry%20Portal%20v2.dc.html', { waitUntil: 'load' });
    await page.waitForFunction(() => window.SOCCore && window.SOCCore.ready, null, { timeout: 20000 });
    await page.getByRole('button', { name: /ตรวจประจำเดือน/ }).click();
    const codeInput = page.locator('input[placeholder="รหัสตรวจเร็ว"]');
    await codeInput.waitFor({ timeout: 10000 });

    /* Open fire extinguisher form without passcode -> quick-fill button must stay hidden */
    await page.getByRole('button', { name: /ถังดับเพลิง/ }).click();
    await page.locator('#fld_mi_fire_ext_tank_no').waitFor({ timeout: 10000 });
    assert.strictEqual(await page.getByRole('button', { name: /ปกติทั้งหมด/ }).count(), 0);

    /* Selecting ชั้นที่ 2 auto-prefixes ชั้น/ถังที่ to "2/" */
    await page.locator('label', { hasText: 'ชั้นที่ 2' }).first().click();
    assert.strictEqual(await page.locator('#fld_mi_fire_ext_tank_no').inputValue(), '2/');

    /* Go back to monthly group, enter passcode 30092546, reopen fire extinguisher */
    await page.getByRole('button', { name: /กลับ|เลือกประเภท/ }).first().click();
    /* Confirm leaving dirty form if shown */
    const leaveBtn = page.getByRole('button', { name: /ออกโดยไม่บันทึก|ทิ้งข้อมูล|ออก/ });
    if (await leaveBtn.count()) await leaveBtn.first().click();
    await codeInput.waitFor({ timeout: 10000 });
    await codeInput.fill('30092546');
    await page.locator('text=ปลดล็อกปุ่มตรวจเร็วแล้ว').waitFor({ timeout: 5000 });

    await page.getByRole('button', { name: /ถังดับเพลิง/ }).click();
    await page.locator('#fld_mi_fire_ext_tank_no').waitFor({ timeout: 10000 });
    const quickBtn = page.getByRole('button', { name: /ปกติทั้งหมด/ });
    await quickBtn.waitFor({ timeout: 5000 });
    await quickBtn.click();

    /* In unlocked mode, manual fields sit in the first section and quick-fill fields sit in the second */
    const sectionOrder = await page.evaluate(() => {
      const secs = Array.from(document.querySelectorAll('section'));
      return {
        headings: secs.map((s) => (s.querySelector('h2')?.textContent || '').trim()),
        firstHasTankNo: !!secs[0]?.querySelector('#fld_mi_fire_ext_tank_no'),
        firstHasType: !!secs[0]?.querySelector('input[name="fld_mi_fire_ext_type"]')
      };
    });
    assert.strictEqual(sectionOrder.headings[0], 'กรอกเอง / ข้อที่ต้องระบุ');
    assert.strictEqual(sectionOrder.headings[1], 'รายการตรวจเร็ว — ปกติ 8 ข้อ (ติ๊กแก้ได้หากพบผิดปกติ)');
    assert.strictEqual(sectionOrder.firstHasTankNo, true);
    assert.strictEqual(sectionOrder.firstHasType, true);

    /* All 8 quick-fill fields (including สลัก: มี) must be checked; tank type must remain unchecked */
    const checkedLabels = await page.evaluate(() => {
      const ids = [
        'mi_fire_ext_size', 'mi_fire_ext_condition', 'mi_fire_ext_gauge', 'mi_fire_ext_pin',
        'mi_fire_ext_weight', 'mi_fire_ext_hose', 'mi_fire_ext_obstruction',
        'mi_fire_ext_label', 'mi_fire_ext_type'
      ];
      const out = {};
      ids.forEach((id) => {
        const el = document.querySelector(`input[name="fld_${id}"]:checked`);
        out[id] = el ? (el.closest('label')?.textContent || '').trim() : '';
      });
      return out;
    });
    assert.strictEqual(checkedLabels.mi_fire_ext_size, '10');
    assert.strictEqual(checkedLabels.mi_fire_ext_condition, 'ปกติ');
    assert.strictEqual(checkedLabels.mi_fire_ext_gauge, 'อยู่ในเกจวัด (สีเขียว)');
    assert.strictEqual(checkedLabels.mi_fire_ext_pin, 'มี');
    assert.strictEqual(checkedLabels.mi_fire_ext_weight, 'ปกติ');
    assert.strictEqual(checkedLabels.mi_fire_ext_hose, 'ปกติ');
    assert.strictEqual(checkedLabels.mi_fire_ext_obstruction, 'ไม่มี');
    assert.strictEqual(checkedLabels.mi_fire_ext_label, 'ปกติ');
    assert.strictEqual(checkedLabels.mi_fire_ext_type, '');
    assert.strictEqual(await page.locator('#fld_mi_fire_ext_checker_name').inputValue(), 'เทพภกรณ์');
    assert.strictEqual(await page.locator('#fld_mi_fire_ext_inspector_name').inputValue(), 'เทพภกรณ์');

    /* Clicking ไฮโดรตอน checks only ไฮโดรตอน (not CO2) and fills the อื่นๆ custom text input */
    await page.locator('label', { hasText: 'ไฮโดรตอน' }).first().click();
    const hydroState = await page.evaluate(() => {
      const radios = Array.from(document.querySelectorAll('input[name="fld_mi_fire_ext_type"]')).map((el) => ({
        label: (el.closest('label')?.textContent || '').trim(),
        checked: el.checked
      }));
      const firstRadio = document.querySelector('input[name="fld_mi_fire_ext_type"]');
      const groupWrap = firstRadio?.closest('.soc-choice-grid')?.parentElement;
      const customInput = groupWrap?.querySelector('input[placeholder="อื่นๆ — พิมพ์รายละเอียดเพิ่มเติม"]');
      return { radios, customValue: customInput ? customInput.value : null };
    });
    assert.strictEqual(hydroState.radios.find((r) => r.label === 'ไฮโดรตอน')?.checked, true);
    assert.strictEqual(hydroState.radios.find((r) => r.label === 'CO2')?.checked, false);
    assert.strictEqual(hydroState.customValue, 'ไฮโดรตอน');
    assert.deepStrictEqual(errors, []);

    /* ACC Door shares the same unlocked quick-fill banner with 7 normal presets */
    await page.getByRole('button', { name: /กลับ|เลือกประเภท/ }).first().click();
    const leaveBtn2 = page.getByRole('button', { name: /ออกโดยไม่บันทึก|ทิ้งข้อมูล|ออก/ });
    if (await leaveBtn2.count()) await leaveBtn2.first().click();
    await page.getByRole('button', { name: /ประตู ACC/ }).click();
    await page.getByRole('button', { name: /ปกติทั้งหมด/ }).waitFor({ timeout: 5000 });
    await page.getByRole('button', { name: /ปกติทั้งหมด/ }).click();
    const accCheck = await page.evaluate(() => {
      const ids = [
        'mi_acc_reader_status', 'mi_acc_electric_lock', 'mi_acc_magnet',
        'mi_acc_alarm_light', 'mi_acc_lock_status', 'mi_acc_sensor_box',
        'mi_acc_emergency_release'
      ];
      const values = {};
      ids.forEach((id) => {
        const el = document.querySelector(`input[name="fld_${id}"]:checked`);
        values[id] = el ? (el.closest('label')?.textContent || '').trim() : '';
      });
      const headings = Array.from(document.querySelectorAll('section')).map((s) => (s.querySelector('h2')?.textContent || '').trim());
      return { values, headings };
    });
    assert.strictEqual(accCheck.headings[0], 'กรอกเอง / ข้อที่ต้องระบุ');
    assert.strictEqual(accCheck.headings[1], 'รายการตรวจเร็ว — ปกติ 7 ข้อ (ติ๊กแก้ได้หากพบผิดปกติ)');
    assert.strictEqual(accCheck.values.mi_acc_reader_status, 'ปกติ');
    assert.strictEqual(accCheck.values.mi_acc_electric_lock, 'ปกติ');
    assert.strictEqual(accCheck.values.mi_acc_magnet, 'ปกติ');
    assert.strictEqual(accCheck.values.mi_acc_alarm_light, 'มีไฟแจ้งเตือน');
    assert.strictEqual(accCheck.values.mi_acc_lock_status, 'ล็อคปกติ');
    assert.strictEqual(accCheck.values.mi_acc_sensor_box, 'ใช้ได้ปกติ');
    assert.strictEqual(accCheck.values.mi_acc_emergency_release, 'ปกติ');
    assert.strictEqual(await page.locator('#fld_mi_acc_checker_name').inputValue(), 'เทพภกรณ์');
    assert.strictEqual(await page.locator('#fld_mi_acc_inspector_name').inputValue(), 'เทพภกรณ์');

    /* Wait for acc_checked_doors RPC and confirm checked doors are excluded from the picker */
    const floor1 = page.locator('label:has(input[name="fld_mi_acc_floor"])', { hasText: /^\s*1\s*$/ }).first();
    if (await floor1.count()) {
      await floor1.click();
      const doorSel = page.locator('#fld_mi_acc_door');
      if (await doorSel.count()) {
        const checkedCodes = await page.evaluate(() => window.SOCCore.accCheckedDoors(window.SOCCore.isoDay(new Date()).slice(0, 7)));
        if (checkedCodes.includes('1-DMC-1')) {
          const opts = await doorSel.locator('option').allTextContents();
          assert.strictEqual(opts.some((t) => t.startsWith('1-DMC-1')), false);
        }
      }
    }

    /* Fire Exit shares the unlocked quick-fill banner; ST 1 and ST 5 floor 3 default outside lock to ไม่ล็อค */
    await page.getByRole('button', { name: /กลับ|เลือกประเภท/ }).first().click();
    const leaveBtn3 = page.getByRole('button', { name: /ออกโดยไม่บันทึก|ทิ้งข้อมูล|ออก/ });
    if (await leaveBtn3.count()) await leaveBtn3.first().click();
    await page.getByRole('button', { name: /ประตูหนีไฟ/ }).click();
    await page.getByRole('button', { name: /ปกติทั้งหมด/ }).waitFor({ timeout: 5000 });
    const getExitLock = () => page.evaluate(() => {
      const el = document.querySelector('input[name="fld_mi_fire_exit_lock_outside"]:checked');
      return el ? (el.closest('label')?.textContent || '').trim() : '';
    });
    await page.locator('label', { hasText: 'ST 2 (ประตูด้านหน้า)' }).first().click();
    await page.locator('#fld_mi_fire_exit_floor').fill('2');
    await page.getByRole('button', { name: /ปกติทั้งหมด/ }).click();
    assert.strictEqual(await getExitLock(), 'ล็อค');

    await page.locator('label', { hasText: 'ST 1 (ประตูกลาง)' }).first().click();
    assert.strictEqual(await getExitLock(), 'ไม่ล็อค');

    await page.locator('label', { hasText: 'ST 5 (หลังห้อง CCTV)' }).first().click();
    await page.locator('#fld_mi_fire_exit_floor').fill('2');
    assert.strictEqual(await getExitLock(), 'ล็อค');
    await page.locator('#fld_mi_fire_exit_floor').fill('3');
    assert.strictEqual(await getExitLock(), 'ไม่ล็อค');
  } finally {
    await ctx.close();
  }
});
