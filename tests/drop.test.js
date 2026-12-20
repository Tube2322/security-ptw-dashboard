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

test('SOCDrop.groupDropFiles groups labeled files and keeps unlabeled files in flat order', () => {
  const files = [
    { pathname: 'p1', name: '1.jpg', size: 100, uploadedAt: 300, group: 'งานประตูชั้น 3' },
    { pathname: 'p2', name: '2.jpg', size: 250, uploadedAt: 200, group: 'งานประตูชั้น 3' },
    { pathname: 'p3', name: '3.pdf', size: 500, uploadedAt: 100, group: '' }
  ];
  const out = drop.groupDropFiles(files);
  assert.strictEqual(out.groups.length, 1);
  assert.strictEqual(out.groups[0].title, 'งานประตูชั้น 3');
  assert.strictEqual(out.groups[0].files.length, 2);
  assert.strictEqual(out.groups[0].totalBytes, 350);
  assert.strictEqual(out.ungrouped.length, 1);
  assert.strictEqual(out.ungrouped[0].name, '3.pdf');

  const flat = drop.groupDropFiles([
    { pathname: 'a', name: 'a.jpg', size: 10, uploadedAt: 3, group: '' },
    { pathname: 'b', name: 'b.jpg', size: 20, uploadedAt: 2, group: '' },
    { pathname: 'c', name: 'c.jpg', size: 30, uploadedAt: 1 }
  ]);
  assert.strictEqual(flat.groups.length, 0);
  assert.deepStrictEqual(flat.ungrouped.map((f) => f.name), ['a.jpg', 'b.jpg', 'c.jpg']);
});

test('api/drop supports grouping 2 of 3 files, renaming, ungrouping, and finish-many with room isolation', async () => {
  const env = { BLOB_READ_WRITE_TOKEN: 'vercel_blob_rw_storeGrp_secretvalue' };
  const store = [];
  const bodies = {};
  const deps = {
    list: async ({ prefix }) => ({
      blobs: store.filter((b) => b.pathname.startsWith(prefix)),
      hasMore: false
    }),
    get: async (pathname) => {
      if (!Object.prototype.hasOwnProperty.call(bodies, pathname)) return { statusCode: 404 };
      return { statusCode: 200, text: bodies[pathname] };
    },
    put: async (pathname, body) => {
      bodies[pathname] = String(body);
      const url = 'https://blob.test/' + pathname;
      const idx = store.findIndex((b) => b.pathname === pathname);
      const rec = { pathname, url, size: bodies[pathname].length, uploadedAt: new Date().toISOString() };
      if (idx >= 0) store[idx] = rec; else store.push(rec);
      return rec;
    },
    del: async (urls) => {
      const arr = Array.isArray(urls) ? urls : [urls];
      arr.forEach((u) => {
        const idx = store.findIndex((b) => b.url === u);
        if (idx >= 0) {
          delete bodies[store[idx].pathname];
          store.splice(idx, 1);
        }
      });
    },
    generateClientToken: async (opts) => 'tok_' + opts.pathname
  };

  const prefix = 'drop/room-556677/';
  const p1 = api.buildPathname(prefix, 'img1.jpg', 'Tube', '', Date.now() - 3000, 'f1');
  const p2 = api.buildPathname(prefix, 'img2.jpg', 'Tube', '', Date.now() - 2000, 'f2');
  const p3 = api.buildPathname(prefix, 'img3.jpg', 'Tube', '', Date.now() - 1000, 'f3', 'งานเดิม');
  [p1, p2, p3].forEach((p, i) => store.push({ pathname: p, url: 'https://blob.test/' + p, size: 100 * (i + 1), uploadedAt: new Date(Date.now() - (3 - i) * 1000).toISOString() }));

  /* Cross-room set-group & finish-many rejected */
  const badGrp = await api.handleAction({ action: 'set-group', room: '999999', pathnames: [p1], group: 'hack' }, {}, env, deps);
  assert.strictEqual(badGrp.status, 403);
  const badFin = await api.handleAction({ action: 'finish-many', room: '999999', pathnames: [p1] }, {}, env, deps);
  assert.strictEqual(badFin.status, 403);

  /* Group files 1 & 2 together; ungroup file 3 */
  const gRes = await api.handleAction({ action: 'set-group', room: '556677', pathnames: [p1, p2], group: 'งานซ่อมกล้องชั้น 3' }, {}, env, deps);
  assert.strictEqual(gRes.status, 200);
  const uRes = await api.handleAction({ action: 'set-group', room: '556677', pathnames: [p3], group: '' }, {}, env, deps);
  assert.strictEqual(uRes.status, 200);

  /* List excludes _groups.json and applies group overrides */
  const listed = await api.handleAction({ action: 'list', room: '556677' }, {}, env, deps);
  assert.strictEqual(listed.status, 200);
  assert.strictEqual(listed.body.files.length, 3);
  const byName = Object.fromEntries(listed.body.files.map((f) => [f.name, f]));
  assert.strictEqual(byName['img1.jpg'].group, 'งานซ่อมกล้องชั้น 3');
  assert.strictEqual(byName['img2.jpg'].group, 'งานซ่อมกล้องชั้น 3');
  assert.strictEqual(byName['img3.jpg'].group, '');

  /* Finish-many deletes the 2 grouped files, leaving img3.jpg */
  const finGrp = await api.handleAction({ action: 'finish-many', room: '556677', pathnames: [p1, p2] }, {}, env, deps);
  assert.strictEqual(finGrp.status, 200);
  assert.strictEqual(finGrp.body.deleted, 2);

  const after = await api.handleAction({ action: 'list', room: '556677' }, {}, env, deps);
  assert.strictEqual(after.body.files.length, 1);
  assert.strictEqual(after.body.files[0].name, 'img3.jpg');
});

test('api/drop falls back to Cloudflare Worker when BLOB_READ_WRITE_TOKEN is absent while keeping TEAM auth', async () => {
  const cfEnv = {
    CF_DROP_URL: 'https://soc-drop-kv.example.workers.dev',
    CF_DROP_SECRET: 'test-secret-xyz'
  };
  let forwarded = null;
  const deps = {
    verifyUser: async (auth) => (auth === 'Bearer valid-jwt' ? { id: 'u1' } : null),
    fetch: async (url, init) => {
      forwarded = { url, headers: init.headers, body: JSON.parse(init.body) };
      return {
        status: 200,
        json: async () => ({ ok: true, provider: 'cf-kv', maxFileBytes: 24 * 1024 * 1024, files: [] })
      };
    }
  };

  /* TEAM room must still require valid JWT even in backup mode */
  const unauth = await api.handleAction({ action: 'list', room: 'TEAM' }, {}, cfEnv, deps);
  assert.strictEqual(unauth.status, 401);
  assert.strictEqual(forwarded, null);

  /* Authorized TEAM request forwards cleanly with X-Drop-Secret */
  const authed = await api.handleAction({ action: 'list', room: 'TEAM' }, { authorization: 'Bearer valid-jwt' }, cfEnv, deps);
  assert.strictEqual(authed.status, 200);
  assert.strictEqual(authed.body.provider, 'cf-kv');
  assert.strictEqual(forwarded.url, 'https://soc-drop-kv.example.workers.dev/');
  assert.strictEqual(forwarded.headers['X-Drop-Secret'], 'test-secret-xyz');
  assert.strictEqual(forwarded.body.action, 'list');
});

test('api/drop uses strongly-consistent index for cf-kv confirm-upload, list, and finish', async () => {
  const cfEnv = {
    CF_DROP_URL: 'https://soc-drop-kv.example.workers.dev',
    CF_DROP_SECRET: 'test-secret-xyz'
  };
  const rows = new Map();
  const forwardedActions = [];
  const index = {
    list: async (room, nowMs) => Array.from(rows.values())
      .filter((r) => r.room === room && r.expires_at > nowMs)
      .map((r) => ({ id: r.pathname, pathname: r.pathname, name: r.name, size: r.size, uploadedAt: r.uploaded_at, expiresAt: r.expires_at, uploader: r.uploader, note: r.note, group: r.grp })),
    upsert: async (row) => { rows.set(row.pathname, row); },
    deletePaths: async (room, pathnames) => { pathnames.forEach((p) => rows.delete(p)); },
    deleteRoom: async (room) => { for (const [k, v] of rows.entries()) if (v.room === room) rows.delete(k); },
    updateGroup: async () => {}
  };
  const deps = {
    index,
    fetch: async (_url, init) => {
      const b = JSON.parse(init.body);
      forwardedActions.push(b.action);
      return { status: 200, json: async () => ({ ok: true, deleted: 1 }) };
    }
  };

  const p = api.buildPathname('drop/room-778899/', 'test.png', 'A', '', Date.now(), 't1');
  const confirmed = await api.handleAction({ action: 'confirm-upload', room: '778899', pathname: p, size: 1234, provider: 'cf-kv' }, {}, cfEnv, deps);
  assert.strictEqual(confirmed.status, 200);
  assert.strictEqual(confirmed.body.file.name, 'test.png');

  /* list serves immediately from index without calling CF KV list */
  const listed = await api.handleAction({ action: 'list', room: '778899' }, {}, cfEnv, deps);
  assert.strictEqual(listed.status, 200);
  assert.strictEqual(listed.body.provider, 'cf-kv');
  assert.strictEqual(listed.body.files.length, 1);
  assert.strictEqual(listed.body.files[0].size, 1234);
  assert.strictEqual(forwardedActions.length, 0);

  /* finish removes from index immediately so subsequent list never resurrects it */
  const fin = await api.handleAction({ action: 'finish', room: '778899', pathname: p }, {}, cfEnv, deps);
  assert.strictEqual(fin.status, 200);
  assert.deepStrictEqual(forwardedActions, ['finish']);

  const after = await api.handleAction({ action: 'list', room: '778899' }, {}, cfEnv, deps);
  assert.strictEqual(after.body.files.length, 0);
});
