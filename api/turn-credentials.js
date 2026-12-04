/* Mints short-lived WebRTC ICE / TURN credentials for SOC Drop so two devices on completely
   different networks (e.g. office Wi-Fi <-> 4G/5G CGNAT or strict corporate firewalls) can
   transfer up to 1 GB end-to-end encrypted without storing a single byte on any server.

   Supports either:
     1) Cloudflare Realtime TURN (1,000 GB/month free):
        CF_TURN_KEY_ID + CF_TURN_API_TOKEN
     2) Any generic TURN server:
        TURN_URLS (comma-separated) + TURN_USERNAME + TURN_CREDENTIAL

   When neither is configured yet, returns standard public STUN servers with hasTurn: false so
   the client never errors and still works on direct LAN / Cone-NAT cross-network links. */

const DEFAULT_STUN = [
  { urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302', 'stun:stun.cloudflare.com:3478'] }
];

async function getIceConfig(env) {
  const e = env || process.env;

  if (e.CF_TURN_KEY_ID && e.CF_TURN_API_TOKEN) {
    try {
      const url = 'https://rtc.live.cloudflare.com/v1/turn/keys/' + encodeURIComponent(e.CF_TURN_KEY_ID) + '/credentials/generate-ice-servers';
      const r = await fetch(url, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + e.CF_TURN_API_TOKEN,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ ttl: 3600 }),
        signal: AbortSignal.timeout(8000)
      });
      if (r.ok) {
        const body = await r.json().catch(() => null);
        if (body && Array.isArray(body.iceServers) && body.iceServers.length) {
          return { iceServers: body.iceServers, hasTurn: true, ttl: 3000 };
        }
      }
    } catch (_) {
      /* fall through to STUN so a transient Cloudflare API hiccup never breaks LAN/STUN drops */
    }
  }

  if (e.TURN_URLS && e.TURN_USERNAME && e.TURN_CREDENTIAL) {
    const urls = String(e.TURN_URLS).split(',').map((s) => s.trim()).filter(Boolean);
    if (urls.length) {
      return {
        iceServers: DEFAULT_STUN.concat([{
          urls,
          username: e.TURN_USERNAME,
          credential: e.TURN_CREDENTIAL
        }]),
        hasTurn: true,
        ttl: 3000
      };
    }
  }

  return { iceServers: DEFAULT_STUN, hasTurn: false, ttl: 300 };
}

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.status(405).json({ error: 'Method not allowed' });
    return;
  }
  const cfg = await getIceConfig(process.env);
  res.status(200).json(cfg);
};

module.exports.getIceConfig = getIceConfig;
module.exports.DEFAULT_STUN = DEFAULT_STUN;
