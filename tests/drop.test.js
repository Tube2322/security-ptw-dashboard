const test = require('node:test');
const assert = require('node:assert');
const drop = require('../Prototype integration complete/soc-drop.js');
const turnApi = require('../api/turn-credentials.js');

test('sanitizeRoom & channelTopic enforce team-room access boundary', () => {
  assert.strictEqual(drop.sanitizeRoom('  ab-12!@# '), 'AB-12');
  assert.strictEqual(drop.channelTopic('team', true), 'soc-drop:team-v1');
  assert.strictEqual(drop.channelTopic('team', false), null, 'guest page must never join TEAM channel');
  assert.strictEqual(drop.channelTopic('AB', false), null, 'room code shorter than 4 chars is rejected');
  assert.strictEqual(drop.channelTopic('482915', false), 'soc-drop:room-482915');
});

test('generateRoomCode produces 6-digit numeric codes for fast cross-network pairing', () => {
  for (let i = 0; i < 20; i++) {
    const code = drop.generateRoomCode();
    assert.match(code, /^\d{6}$/);
  }
});

test('turn-credentials returns default STUN when unconfigured and TURN when configured', async () => {
  const noTurn = await turnApi.getIceConfig({});
  assert.strictEqual(noTurn.hasTurn, false);
  assert.ok(Array.isArray(noTurn.iceServers) && noTurn.iceServers.length >= 1);

  const custom = await turnApi.getIceConfig({
    TURN_URLS: 'turn:relay.example.com:3478?transport=tcp,turns:relay.example.com:443?transport=tcp',
    TURN_USERNAME: 'u1',
    TURN_CREDENTIAL: 'p1'
  });
  assert.strictEqual(custom.hasTurn, true);
  assert.ok(custom.iceServers.some(s => s.username === 'u1' && s.credential === 'p1' && s.urls.length === 2));
});

test('formatBytes, formatEta & detectDevice return clear human-readable labels', () => {
  assert.strictEqual(drop.formatBytes(0), '0 B');
  assert.strictEqual(drop.formatBytes(512), '512 B');
  assert.strictEqual(drop.formatBytes(2048), '2.0 KB');
  assert.strictEqual(drop.formatBytes(5 * 1024 * 1024), '5.00 MB');
  assert.strictEqual(drop.MAX_BYTES, 1024 * 1024 * 1024);
  assert.strictEqual(drop.formatEta(50 * 1024 * 1024, 10 * 1024 * 1024), 'เหลือ ~5 วิ');
  assert.strictEqual(drop.formatEta(125 * 1024 * 1024, 1 * 1024 * 1024), 'เหลือ ~2 นาที 5 วิ');

  const win = drop.detectDevice('Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/125.0.0.0 Safari/537.36');
  assert.strictEqual(win.kind, 'desktop');
  assert.strictEqual(win.label, 'Windows · Chrome');

  const ios = drop.detectDevice('Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 Version/17.4 Mobile/15E148 Safari/604.1');
  assert.strictEqual(ios.kind, 'mobile');
  assert.strictEqual(ios.label, 'iPhone · Safari');
});

test('bytesToBase64 / base64ToBytes round-trips arbitrary binary payloads', () => {
  const raw = new Uint8Array(30000);
  for (let i = 0; i < raw.length; i++) raw[i] = (i * 37) & 0xff;
  const b64 = drop.bytesToBase64(raw);
  const back = drop.base64ToBytes(b64);
  assert.strictEqual(back.length, raw.length);
  for (let i = 0; i < raw.length; i++) {
    if (back[i] !== raw[i]) assert.fail('byte mismatch at index ' + i);
  }
});

test('normalizePeers hides self and deduplicates multi-entry presence', () => {
  const peers = drop.normalizePeers({
    self: [{ peerId: 'self', name: 'Me', joinedAt: 1, updatedAt: 1 }],
    p1: [
      { peerId: 'p1', name: 'Old Name', deviceKind: 'mobile', joinedAt: 10, updatedAt: 10 },
      { peerId: 'p1', name: 'New Name', deviceKind: 'mobile', joinedAt: 10, updatedAt: 25 }
    ],
    p2: [{ peerId: 'p2', name: 'Desktop', deviceKind: 'desktop', joinedAt: 5, updatedAt: 5 }]
  }, 'self');
  assert.strictEqual(peers.length, 2);
  assert.strictEqual(peers[0].id, 'p2');
  assert.strictEqual(peers[1].id, 'p1');
  assert.strictEqual(peers[1].name, 'New Name');
});

test('buildDropUrl resolves shareable room link and never exposes TEAM', () => {
  assert.strictEqual(
    drop.buildDropUrl('https://security-ptw-dashboard.vercel.app/admin', 'K7P9M2'),
    'https://security-ptw-dashboard.vercel.app/drop.html?room=K7P9M2'
  );
  assert.strictEqual(
    drop.buildDropUrl('http://localhost:4173/SOC%20Admin%20Console%20v2.dc.html', 'abc123'),
    'http://localhost:4173/drop.html?room=ABC123'
  );
  assert.strictEqual(drop.buildDropUrl('https://security-ptw-dashboard.vercel.app/admin', 'TEAM'), '');
});

test('createChunkAssembler reassembles multi-file streams accurately', () => {
  const asm = drop.createChunkAssembler([
    { name: 'a.txt', size: 5, mime: 'text/plain' },
    { name: 'b.bin', size: 4, mime: 'application/octet-stream' }
  ]);
  asm.startFile(0);
  asm.pushChunk(new Uint8Array([72, 101]));
  const p1 = asm.pushChunk(new Uint8Array([108, 108, 111]));
  assert.strictEqual(p1.received, 5);
  assert.strictEqual(p1.total, 9);
  const f0 = asm.finishFile(0);
  assert.strictEqual(f0.name, 'a.txt');
  assert.strictEqual(f0.size, 5);

  asm.startFile(1);
  asm.pushChunk(new Uint8Array([1, 2, 3, 4]));
  const f1 = asm.finishFile(1);
  assert.strictEqual(f1.name, 'b.bin');
  assert.strictEqual(f1.size, 4);
  assert.strictEqual(asm.progress().received, 9);
});

/* In-memory mock Supabase Realtime bus so we can exercise the full session handshake,
   relay chunk transfer, decline, cancel, and text drop in Node without touching network */
function createMockRealtime() {
  const rooms = {};
  function getRoom(topic) {
    if (!rooms[topic]) rooms[topic] = { subs: [], presence: {} };
    return rooms[topic];
  }
  return {
    createClient() {
      return {
        channel(topic, cfg) {
          const r = getRoom(topic);
          const key = cfg && cfg.config && cfg.config.presence && cfg.config.presence.key;
          const handlers = { presence: [], broadcast: [] };
          const ch = {
            _topic: topic,
            _key: key,
            on(kind, _filter, fn) { if (handlers[kind]) handlers[kind].push(fn); return ch; },
            presenceState() { return Object.assign({}, r.presence); },
            subscribe(cb) {
              r.subs.push({ ch, handlers });
              if (cb) setImmediate(() => cb('SUBSCRIBED'));
              return ch;
            },
            track(meta) {
              r.presence[key] = [meta];
              r.subs.forEach(s => s.handlers.presence.forEach(fn => fn()));
              return Promise.resolve();
            },
            untrack() {
              delete r.presence[key];
              r.subs.forEach(s => s.handlers.presence.forEach(fn => fn()));
              return Promise.resolve();
            },
            send(msg) {
              r.subs.forEach(s => {
                if (s.ch !== ch) {
                  setImmediate(() => s.handlers.broadcast.forEach(fn => fn({ payload: msg.payload })));
                }
              });
              return Promise.resolve();
            }
          };
          return ch;
        },
        removeChannel(ch) {
          const r = rooms[ch._topic];
          if (!r) return;
          r.subs = r.subs.filter(s => s.ch !== ch);
          delete r.presence[ch._key];
          r.subs.forEach(s => s.handlers.presence.forEach(fn => fn()));
        }
      };
    }
  };
}

test('two sessions enforce 1 GB cap, transfer chunked binary via relay, and retain zero files after download', async () => {
  const bus = createMockRealtime();
  const receivedBlobs = [];
  const revokedUrls = [];
  const origCreateObjUrl = global.URL.createObjectURL;
  const origRevokeObjUrl = global.URL.revokeObjectURL;
  global.URL.createObjectURL = (blob) => { receivedBlobs.push(blob); return 'blob:mock-' + receivedBlobs.length; };
  global.URL.revokeObjectURL = (u) => { revokedUrls.push(u); };

  let stateA = null, stateB = null;
  const a = drop.createSession({ supabase: bus.createClient(), room: 'ROOM42', allowTeam: false, name: 'เครื่อง A', onState: s => { stateA = s; } });
  const b = drop.createSession({ supabase: bus.createClient(), room: 'ROOM42', allowTeam: false, name: 'เครื่อง B', onState: s => { stateB = s; } });

  try {
    a.connect('ROOM42');
    b.connect('ROOM42');
    await new Promise(r => setTimeout(r, 30));

    assert.strictEqual(stateA.peers.length, 1);
    assert.strictEqual(stateA.peers[0].name, 'เครื่อง B');
    assert.strictEqual(stateB.peers.length, 1);
    assert.strictEqual(stateB.peers[0].name, 'เครื่อง A');

    /* Reject transfers larger than 1 GB */
    const tooBig = a.sendFiles(stateA.peers[0].id, [{ name: 'huge.mp4', size: 1024 * 1024 * 1024 + 1, type: 'video/mp4' }]);
    assert.ok(tooBig && tooBig.error && /1 GB/.test(tooBig.error), 'files over 1 GB must be rejected');

    /* Text message drop */
    a.sendText(stateA.peers[0].id, 'เช็คกล้องชั้น 3 ด้วยครับ');
    await new Promise(r => setTimeout(r, 20));
    assert.strictEqual(stateB.messages.length, 1);
    assert.strictEqual(stateB.messages[0].text, 'เช็คกล้องชั้น 3 ด้วยครับ');

    /* Binary file > 2 relay chunks (~60 KB) */
    const payload = new Uint8Array(60000);
    for (let i = 0; i < payload.length; i++) payload[i] = (i * 13 + 7) & 0xff;
    const mockFile = {
      name: 'cctv-report.bin',
      size: payload.length,
      type: 'application/octet-stream',
      slice(start, end) {
        const sub = payload.slice(start, end);
        return { arrayBuffer: () => Promise.resolve(sub.buffer.slice(sub.byteOffset, sub.byteOffset + sub.byteLength)) };
      }
    };

    const tx = a.sendFiles(stateA.peers[0].id, [mockFile]);
    assert.ok(tx && tx.transferId);
    await new Promise(r => setTimeout(r, 30));
    assert.strictEqual(stateB.incomingOffers.length, 1);
    assert.strictEqual(stateB.incomingOffers[0].files[0].name, 'cctv-report.bin');

    await b.acceptOffer(tx.transferId, { saveToDisk: false });
    await new Promise(r => setTimeout(r, 150));

    assert.strictEqual(stateA.transfers[0].state, 'done');
    assert.strictEqual(stateB.transfers[0].state, 'done');
    /* Zero retention: session state keeps NO receivedFiles list or Blob URLs */
    assert.strictEqual(stateB.receivedFiles, undefined);

    const outBuf = new Uint8Array(await receivedBlobs[0].arrayBuffer());
    assert.strictEqual(outBuf.length, payload.length);
    for (let i = 0; i < payload.length; i++) {
      if (outBuf[i] !== payload[i]) assert.fail('received byte mismatch at ' + i);
    }
  } finally {
    a.destroy();
    b.destroy();
    global.URL.createObjectURL = origCreateObjUrl;
    global.URL.revokeObjectURL = origRevokeObjUrl;
  }
});
