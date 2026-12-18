const test = require('node:test');
const assert = require('node:assert');
const ui = require('../Prototype integration complete/soc-cctv-ai.js');
const api = require('../api/cctv-ai.js');

test('SOCCctvAi exposes 18 NVR6 cameras across plate, hybrid, and park roles', () => {
  assert.strictEqual(ui.NVR_IP, '192.168.25.205');
  assert.strictEqual(ui.CAMERAS.length, 18);
  assert.strictEqual(ui.CAMERAS.filter((c) => c.role === 'plate').length, 3);
  assert.strictEqual(ui.CAMERAS.filter((c) => c.role === 'hybrid').length, 4);
  assert.strictEqual(ui.CAMERAS.filter((c) => c.role === 'park').length, 11);
});

test('SOCCctvAi normalizes Thai plates, matches staff whitelist, computes stats, and filters events', () => {
  const staff = ui.parseStaffLines('ฉจ 8794, คุณสมชาย, วิศวกรรม\nกข-1234, พญ.วิภา, OPD');
  assert.strictEqual(staff.length, 2);
  assert.strictEqual(ui.normalizePlate('ฉจ-8794 '), 'ฉจ8794');

  const raw = [
    { id: 'e1', date: '2026-12-18', capturedAt: 200, plate: 'ฉจ8794', entryCam: 'FD-OD-2-7', parkCam: 'FD-OD-2-4', status: 'verified', carImg: 'data:image/jpeg;base64,aa', personImg: 'data:image/jpeg;base64,bb' },
    { id: 'e2', date: '2026-12-18', capturedAt: 100, plate: 'ขค 9999', entryCam: 'FD-OD-1-1', parkCam: 'FD-OD-1-5', status: 'alert', carImg: 'data:image/jpeg;base64,cc', personImg: '' }
  ];
  const enriched = ui.enrichEvents(raw, staff);
  assert.strictEqual(enriched[0].isStaff, true);
  assert.strictEqual(enriched[0].staffName, 'คุณสมชาย');
  assert.strictEqual(enriched[1].isStaff, undefined);

  const stats = ui.computeStats(enriched);
  assert.strictEqual(stats.total, 2);
  assert.strictEqual(stats.staff, 1);
  assert.strictEqual(stats.unknown, 1);
  assert.strictEqual(stats.dual, 1);
  assert.strictEqual(stats.byCam['FD-OD-2-7'], 1);

  assert.strictEqual(ui.filterEvents(enriched, { camera: 'FD-OD-1-5' }).length, 1);
  assert.strictEqual(ui.filterEvents(enriched, { tab: 'staff' }).length, 1);
  assert.strictEqual(ui.filterEvents(enriched, { query: 'สมชาย' }).length, 1);

  assert.deepStrictEqual(ui.resolveRemoteCameras('one', 'FD-OD-2-7'), ['FD-OD-2-7']);
  assert.strictEqual(ui.resolveRemoteCameras('hybrid').length, 4);
  assert.strictEqual(ui.resolveRemoteCameras('plate').length, 3);
  assert.deepStrictEqual(ui.resolveRemoteCameras('all'), []);
  assert.strictEqual(ui.calcRangeMinutes('06:00', '08:00'), 120);
  assert.strictEqual(ui.calcRangeMinutes('23:30', '01:00'), 90);
  assert.strictEqual(ui.formatDurationThai(45), '45 วิ');
  assert.strictEqual(ui.formatDurationThai(380), '6 นาที 20 วิ');
  assert.strictEqual(ui.formatDurationThai(4500), '1 ชม. 15 นาที');
  assert.ok(ui.estimateJobTiming('live', 18, 0, 'plate_person').includes('ไม่จำกัดเวลา'));
  assert.ok(ui.estimateJobTiming('live', 18, 0, 'plate_person').includes('18 กล้อง'));
  assert.ok(ui.estimateJobTiming('playback', 18, 120, 'plate_person').includes('จับทะเบียน + ตามไปจุดจอด + แคปคนลงจากรถ'));
  assert.ok(ui.estimateJobTiming('playback', 18, 120, 'person_only').includes('ตรวจจับบุคคล'));
  assert.ok(ui.estimateJobTiming('test', 1, 0).includes('3–5 วินาที'));
  assert.strictEqual(ui.formatRoutePath({ routePath: ['FD-OD-2-1', 'FD-OD-2-4', 'FD-OD-2-7'] }), 'D10 · FD-OD-2-1 → D13 · FD-OD-2-4 → D16 · FD-OD-2-7');
  assert.strictEqual(ui.formatRoutePath({ entryCam: 'FD-OD-1-1', parkCam: 'FD-OD-1-6' }), 'D1 · FD-OD-1-1 → D6 · FD-OD-1-6');
});

test('api/cctv-ai enforces auth, ingests/lists/updates/deletes AI detection events', async () => {
  const env = { BLOB_READ_WRITE_TOKEN: 'vercel_blob_rw_ai_secret', CCTV_AI_KEY: 'agent-secret-123' };
  const store = [];
  const bodies = {};
  const deps = {
    verifyUser: async (auth) => (auth === 'Bearer valid-jwt' ? { id: 'u1' } : null),
    list: async ({ prefix }) => ({ blobs: store.filter((b) => b.pathname.startsWith(prefix)), hasMore: false }),
    get: async (pathname) => (Object.prototype.hasOwnProperty.call(bodies, pathname) ? { statusCode: 200, text: bodies[pathname] } : { statusCode: 404 }),
    put: async (pathname, body) => {
      bodies[pathname] = String(body);
      const rec = { pathname, url: 'https://blob.test/' + pathname, size: bodies[pathname].length, uploadedAt: new Date().toISOString() };
      const idx = store.findIndex((b) => b.pathname === pathname);
      if (idx >= 0) store[idx] = rec; else store.push(rec);
      return rec;
    },
    del: async (urls) => {
      (Array.isArray(urls) ? urls : [urls]).forEach((u) => {
        const idx = store.findIndex((b) => b.url === u);
        if (idx >= 0) { delete bodies[store[idx].pathname]; store.splice(idx, 1); }
      });
    }
  };

  /* Unauthorized blocked */
  const unauth = await api.handleAction({ action: 'list' }, {}, env, deps);
  assert.strictEqual(unauth.status, 401);

  /* Local Python agent sends heartbeat (with live preview, ETA, progress & cooperative activeJourneys) & ingests with x-cctv-key */
  const hb = await api.handleAction({
    action: 'heartbeat',
    status: { state: 'running', mode: 'playback', mission: 'plate_person', date: '2026-12-18', startTime: '06:00', endTime: '08:00', currentCam: 'FD-OD-2-7', doneCams: 5, totalCams: 18, eventsFound: 1, device: 'CPU', host: 'SOC-PC', agentVersion: '8.0', message: 'กำลังสแกน D16', previewImg: 'data:image/jpeg;base64,live123', previewCam: 'FD-OD-2-7 (D16)', cars: 2, persons: 1, lastCmdId: 'cmd_1', startedAt: 1700000000000, durationMin: 120, clipTime: '06:32:10', progressPct: 28, etaSec: 420, frameSeq: 12, memoryCount: 14, reidBackend: 'mobilenetv3', activeJourneys: [{ vehicleKey: 'P_8794', plate: 'ฉจ 8794', vehicleType: 'SUV', vehicleColor: 'ขาว', lastCam: 'FD-OD-2-4', zone: 'ลานจอด โซน 2', route: ['FD-OD-2-1', 'FD-OD-2-4', 'BAD-CAM'], matchScore: 91, visitCount: 3, state: 'tracking', updatedAt: 1700000001000 }] }
  }, { 'x-cctv-key': 'agent-secret-123' }, env, deps);
  assert.strictEqual(hb.status, 200);
  assert.strictEqual(hb.body.agentStatus.agentVersion, '8.0');
  assert.strictEqual(hb.body.agentStatus.mission, 'plate_person');
  assert.strictEqual(hb.body.agentStatus.doneCams, 5);
  assert.strictEqual(hb.body.agentStatus.durationMin, 120);
  assert.strictEqual(hb.body.agentStatus.progressPct, 28);
  assert.strictEqual(hb.body.agentStatus.etaSec, 420);
  assert.strictEqual(hb.body.agentStatus.clipTime, '06:32:10');
  assert.strictEqual(hb.body.agentStatus.memoryCount, 14);
  assert.strictEqual(hb.body.agentStatus.reidBackend, 'mobilenetv3');
  assert.strictEqual(hb.body.agentStatus.activeJourneys.length, 1);
  assert.deepStrictEqual(hb.body.agentStatus.activeJourneys[0].route, ['FD-OD-2-1', 'FD-OD-2-4']);
  assert.strictEqual(hb.body.liveFrame.cars, 2);
  assert.strictEqual(hb.body.liveFrame.frameSeq, 12);

  /* Subsequent heartbeat without previewImg must preserve liveFrame */
  const hb2 = await api.handleAction({
    action: 'heartbeat',
    status: { state: 'standby', host: 'SOC-PC', message: 'พร้อมรับคำสั่ง' }
  }, { 'x-cctv-key': 'agent-secret-123' }, env, deps);
  assert.strictEqual(hb2.status, 200);
  assert.strictEqual(hb2.body.liveFrame, null);

  /* Remote command: agent key blocked (403), Admin Console user JWT allowed (200) */
  const cmdForbidden = await api.handleAction({ action: 'command', command: { op: 'start', mode: 'live', cameras: ['FD-OD-2-7'] } }, { 'x-cctv-key': 'agent-secret-123' }, env, deps);
  assert.strictEqual(cmdForbidden.status, 403);

  const cmdOk = await api.handleAction({ action: 'command', command: { op: 'start', mode: 'playback', mission: 'person_only', targetPlate: 'ฉจ 8794', targetColor: 'แดง', cameras: ['FD-OD-2-7', 'INVALID-CAM'], workers: 2, durationMin: 120 } }, { authorization: 'Bearer valid-jwt' }, env, deps);
  assert.strictEqual(cmdOk.status, 200);
  assert.deepStrictEqual(cmdOk.body.command.cameras, ['FD-OD-2-7']);
  assert.strictEqual(cmdOk.body.command.mission, 'person_only');
  assert.strictEqual(cmdOk.body.command.targetPlate, 'ฉจ 8794');
  assert.strictEqual(cmdOk.body.command.targetColor, 'แดง');
  assert.strictEqual(cmdOk.body.command.durationMin, 120);

  const polled = await api.handleAction({ action: 'poll_command' }, { 'x-cctv-key': 'agent-secret-123' }, env, deps);
  assert.strictEqual(polled.status, 200);
  assert.strictEqual(polled.body.command.id, cmdOk.body.command.id);

  const cmdUpd = await api.handleAction({ action: 'command', command: { op: 'update' } }, { authorization: 'Bearer valid-jwt' }, env, deps);
  assert.strictEqual(cmdUpd.status, 200);
  assert.strictEqual(cmdUpd.body.command.op, 'update');
  const cmdRestore = await api.handleAction({ action: 'command', command: { id: cmdOk.body.command.id, op: 'start', mode: 'playback', mission: 'person_only', targetPlate: 'ฉจ 8794', targetColor: 'แดง', cameras: ['FD-OD-2-7'], workers: 2, durationMin: 120 } }, { authorization: 'Bearer valid-jwt' }, env, deps);
  assert.strictEqual(cmdRestore.status, 200);

  const liveSt = await api.handleAction({ action: 'live_status' }, { authorization: 'Bearer valid-jwt' }, env, deps);
  assert.strictEqual(liveSt.status, 200);
  assert.strictEqual(liveSt.body.liveFrame.img, 'data:image/jpeg;base64,live123');
  assert.strictEqual(liveSt.body.agentCommand.id, cmdOk.body.command.id);

  const ing = await api.handleAction({
    action: 'ingest',
    event: { id: 'det1', date: '2026-12-18', plate: 'ฉจ 8794', province: 'ชลบุรี', plateConf: 95, entryCam: 'FD-OD-2-1', parkCam: 'FD-OD-2-4', routePath: ['FD-OD-2-1', 'FD-OD-2-4', 'INVALID'], matchScore: 92, matchReason: 'Re-ID ภาพรถ 90%', exitProof: 'spawn_at_door_parked', visitCount: 4, driverMatch: 'ตรงผู้ขับเดิม 88%', driverOutfit: 'เสื้อสีขาว · กางเกงสีดำ', carImg: 'data:image/jpeg;base64,abc', personImg: 'data:image/jpeg;base64,def' }
  }, { 'x-cctv-key': 'agent-secret-123' }, env, deps);
  assert.strictEqual(ing.status, 200);
  assert.strictEqual(ing.body.event.plate, 'ฉจ 8794');
  assert.deepStrictEqual(ing.body.event.routePath, ['FD-OD-2-1', 'FD-OD-2-4']);
  assert.strictEqual(ing.body.event.matchScore, 92);
  assert.strictEqual(ing.body.event.exitProof, 'spawn_at_door_parked');
  assert.strictEqual(ing.body.event.visitCount, 4);
  assert.strictEqual(ing.body.event.driverMatch, 'ตรงผู้ขับเดิม 88%');
  assert.strictEqual(ing.body.event.driverOutfit, 'เสื้อสีขาว · กางเกงสีดำ');

  /* Admin Console lists & verifies with Supabase JWT */
  const listed = await api.handleAction({ action: 'list', date: '2026-12-18' }, { authorization: 'Bearer valid-jwt' }, env, deps);
  assert.strictEqual(listed.status, 200);
  assert.strictEqual(listed.body.events.length, 1);
  assert.strictEqual(listed.body.agentStatus.state, 'standby');
  assert.strictEqual(listed.body.liveFrame.cam, 'FD-OD-2-7 (D16)');
  assert.strictEqual(listed.body.agentCommand.op, 'start');

  const upd = await api.handleAction({
    action: 'update', id: 'det1', date: '2026-12-18', patch: { status: 'verified', staffName: 'คุณสมชาย' }
  }, { authorization: 'Bearer valid-jwt' }, env, deps);
  assert.strictEqual(upd.status, 200);
  assert.strictEqual(upd.body.event.status, 'verified');
  assert.strictEqual(upd.body.event.isStaff, true);

  const del = await api.handleAction({ action: 'delete', id: 'det1', date: '2026-12-18' }, { authorization: 'Bearer valid-jwt' }, env, deps);
  assert.strictEqual(del.status, 200);
  assert.strictEqual(del.body.deleted, 1);
  assert.strictEqual(store.filter((b) => b.pathname.startsWith('cctv-ai/events/')).length, 0);
});

test('SOCCctvAi power toggle persists disabled state in storage', () => {
  const mem = new Map();
  const mockStorage = {
    getItem: (k) => (mem.has(k) ? mem.get(k) : null),
    setItem: (k, v) => mem.set(k, String(v)),
    removeItem: (k) => mem.delete(k)
  };
  assert.strictEqual(ui.DISABLED_STORAGE_KEY, 'soc_cctv_ai_disabled_v1');
  assert.strictEqual(ui.isSystemDisabled(mockStorage), false);
  ui.setSystemDisabled(true, mockStorage);
  assert.strictEqual(mem.get(ui.DISABLED_STORAGE_KEY), '1');
  assert.strictEqual(ui.isSystemDisabled(mockStorage), true);
  ui.setSystemDisabled(false, mockStorage);
  assert.strictEqual(mem.has(ui.DISABLED_STORAGE_KEY), false);
  assert.strictEqual(ui.isSystemDisabled(mockStorage), false);
});
