const test = require('node:test');
const assert = require('node:assert');
const drop = require('../Prototype integration complete/soc-drop.js');
const api = require('../api/drop.js');

test('sanitizeRoom & channelTopic enforce team-room access boundary', () => {
  assert.strictEqual(drop.sanitizeRoom('  ab-12!@# '), 'AB-12');
  assert.strictEqual(drop.channelTopic('team', true), 'soc-drop:team-v1');
  assert.strictEqual(drop.channelTopic('team', false), null, 'guest page must never join TEAM channel');
  assert.strictEqual(drop.channelTopic('AB', false), null, 'room code shorter than 4 chars is rejected');
  assert.strictEqual(drop.channelTopic('482915', false), 'soc-drop:room-482915');
});

test('generateRoomCode produces 6-digit numeric codes', () => {
  for (let i = 0; i < 20; i++) {
    assert.match(drop.generateRoomCode(), /^\d{6}$/);
  }
});

test('format helpers and file type badges work cleanly', () => {
  assert.strictEqual(drop.MAX_FILE_BYTES, 1024 * 1024 * 1024);
  assert.strictEqual(drop.formatBytes(0), '0 B');
  assert.strictEqual(drop.formatBytes(2048), '2.0 KB');
  assert.strictEqual(drop.formatBytes(65 * 1024 * 1024), '65.00 MB');
  assert.strictEqual(drop.formatEta(50 * 1024 * 1024, 10 * 1024 * 1024), 'เหลือ ~5 วิ');
  assert.strictEqual(drop.fileIconFor('cctv_clip.mp4').tag, 'VIDEO');
  assert.strictEqual(drop.fileIconFor('OneDrive_1_12-4-2026.zip').tag, 'ZIP');
  assert.strictEqual(drop.fileIconFor('report.xlsx').tag, 'EXCEL');
  assert.strictEqual(
    drop.buildDropUrl('https://security-ptw-dashboard.vercel.app/admin', '482915'),
    'https://security-ptw-dashboard.vercel.app/drop.html?room=482915'
  );
  assert.strictEqual(drop.buildDropUrl('https://security-ptw-dashboard.vercel.app/admin', 'TEAM'), '');
});

test('api/drop pathname round-trips Thai filenames, uploader, and note', () => {
  const prefix = api.roomPrefix('482915');
  assert.strictEqual(prefix, 'drop/room-482915/');
  const p = api.buildPathname(prefix, 'คลิปกล้องชั้น3.mp4', 'หัวหน้าวันชัย', 'ช่วงเวลา 14:00-15:00', 1796380000000, 'abc123');
  const parsed = api.parsePathname(p);
  assert.strictEqual(parsed.id, 'abc123');
  assert.strictEqual(parsed.createdAt, 1796380000000);
  assert.strictEqual(parsed.name, 'คลิปกล้องชั้น3.mp4');
  assert.strictEqual(parsed.uploader, 'หัวหน้าวันชัย');
  assert.strictEqual(parsed.note, 'ช่วงเวลา 14:00-15:00');
});

test('api/drop enforces TEAM auth, 1 GB cap, room isolation, 24h expiry sweep, and immediate delete on finish', async () => {
  const env = { BLOB_READ_WRITE_TOKEN: 'vercel_blob_rw_storeTest123_secretvalue' };
  const store = [];
  const deletedUrls = [];
  const deps = {
    verifyUser: async (auth) => (auth === 'Bearer valid-jwt' ? { id: 'u1', email: 'admin@ptw.th' } : null),
    list: async ({ prefix }) => ({
      blobs: store.filter((b) => b.pathname.startsWith(prefix)),
      hasMore: false
    }),
    del: async (urls) => {
      const arr = Array.isArray(urls) ? urls : [urls];
      arr.forEach((u) => {
        deletedUrls.push(u);
        const idx = store.findIndex((b) => b.url === u);
        if (idx >= 0) store.splice(idx, 1);
      });
    },
    generateClientToken: async (opts) => 'vercel_blob_client_storeTest123_' + Buffer.from(opts.pathname).toString('base64'),
    issueSignedToken: async ({ pathname }) => ({ clientSigningToken: 'sig', delegationToken: 'del_' + pathname }),
    presignUrl: async (_tok, { pathname }) => ({ presignedUrl: 'https://storeTest123.private.blob.vercel-storage.com/' + pathname + '?sig=ok' }),
    getDownloadUrl: (u) => u + '&download=1'
  };

  /* 1. TEAM room requires valid Supabase JWT */
  const unauth = await api.handleAction({ action: 'list', room: 'TEAM' }, {}, env, deps);
  assert.strictEqual(unauth.status, 401);

  const authed = await api.handleAction({ action: 'list', room: 'TEAM' }, { authorization: 'Bearer valid-jwt' }, env, deps);
  assert.strictEqual(authed.status, 200);

  /* 2. 1 GB hard cap enforced */
  const tooBig = await api.handleAction({ action: 'upload-token', room: '482915', filename: 'big.zip', size: api.MAX_FILE_BYTES + 1 }, {}, env, deps);
  assert.strictEqual(tooBig.status, 413);

  /* 3. Valid upload token scoped to room */
  const tokRes = await api.handleAction({ action: 'upload-token', room: '482915', filename: 'OneDrive_1_12-4-2026.zip', size: 65 * 1024 * 1024, uploader: 'Tube', note: 'ไฟล์ส่งต่อ' }, {}, env, deps);
  assert.strictEqual(tokRes.status, 200);
  assert.ok(tokRes.body.pathname.startsWith('drop/room-482915/'));
  assert.strictEqual(tokRes.body.storeId, 'storeTest123');

  /* Simulate uploaded blob + one expired (>24h) blob in same room */
  const livePath = tokRes.body.pathname;
  const expiredPath = api.buildPathname('drop/room-482915/', 'old.zip', 'Old', '', Date.now() - 25 * 3600 * 1000, 'old1');
  store.push(
    { pathname: livePath, url: 'https://blob.test/' + livePath, size: 65 * 1024 * 1024, uploadedAt: new Date().toISOString() },
    { pathname: expiredPath, url: 'https://blob.test/' + expiredPath, size: 1000, uploadedAt: new Date(Date.now() - 25 * 3600 * 1000).toISOString() }
  );

  /* 4. List returns live file and automatically sweeps expired file */
  const listed = await api.handleAction({ action: 'list', room: '482915' }, {}, env, deps);
  assert.strictEqual(listed.status, 200);
  assert.strictEqual(listed.body.files.length, 1);
  assert.strictEqual(listed.body.files[0].name, 'OneDrive_1_12-4-2026.zip');
  assert.strictEqual(listed.body.files[0].uploader, 'Tube');
  assert.strictEqual(listed.body.files[0].note, 'ไฟล์ส่งต่อ');
  assert.strictEqual(deletedUrls.length, 1, 'expired blob was swept automatically');

  /* 5. Room isolation: another room cannot download or delete this room's file */
  const crossDl = await api.handleAction({ action: 'download-url', room: '999999', pathname: livePath }, {}, env, deps);
  assert.strictEqual(crossDl.status, 403);
  const crossDel = await api.handleAction({ action: 'finish', room: '999999', pathname: livePath }, {}, env, deps);
  assert.strictEqual(crossDel.status, 403);

  /* 6. Authorized room gets same-origin signed streaming download URL (plus direct backup) */
  const dl = await api.handleAction({ action: 'download-url', room: '482915', pathname: livePath }, {}, env, deps);
  assert.strictEqual(dl.status, 200);
  assert.match(dl.body.downloadUrl, /^\/api\/drop-download\?t=/);
  assert.match(dl.body.directUrl, /download=1/);

  /* 7. Clicking "จบงาน" immediately deletes blob from storage */
  const fin = await api.handleAction({ action: 'finish', room: '482915', pathname: livePath }, {}, env, deps);
  assert.strictEqual(fin.status, 200);
  assert.strictEqual(fin.body.deleted, 1);
  assert.strictEqual(store.length, 0, 'blob store is completely empty after finish');
});
