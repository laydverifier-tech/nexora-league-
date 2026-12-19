// Vercel serverless function: receives a registration and forwards it to Telegram.
// The bot token and chat id live ONLY in Vercel Environment Variables:
//   TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID

const { status, publicStatus, redis } = require('./_lib');
const TG = 'https://api.telegram.org/bot';
const esc = s => String(s == null ? '' : s).replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
const clip = (s, n) => String(s == null ? '' : s).trim().slice(0, n);

function parseImage(dataUrl) {
  const m = /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl || '');
  if (!m) return null;
  const buf = Buffer.from(m[2], 'base64');
  if (buf.length < 100 || buf.length > 1500000) return null;
  return { buf, type: 'image/' + m[1], ext: m[1] === 'jpeg' ? 'jpg' : m[1] };
}

module.exports = async (req, res) => {
  if (req.method !== 'POST') return res.status(405).json({ ok: false, error: 'POST only' });

  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chat = process.env.TELEGRAM_CHAT_ID;
  if (!token || !chat) return res.status(500).json({ ok: false, error: 'Server is not configured' });

  let b = req.body;
  if (typeof b === 'string') { try { b = JSON.parse(b); } catch (e) { b = null; } }
  if (!b || typeof b !== 'object') return res.status(400).json({ ok: false, error: 'Bad request' });
  if (b.hp) return res.status(200).json({ ok: true, id: 'NFPL-0000', photos: true }); // honeypot

  const team = clip(b.team, 40), country = clip(b.country, 40), wa = clip(b.whatsapp, 30);
  const group = b.group === 'A' || b.group === 'B' ? b.group : '';
  const method = clip(b.method, 20), ref = clip(b.ref, 80);
  const players = Array.isArray(b.players) ? b.players.slice(0, 6) : [];
  if (!team || !country || !wa || !group || !ref || players.length < 4)
    return res.status(400).json({ ok: false, error: 'Missing fields' });

  // capacity check (skipped when no database is configured)
  let st = null, slot = null;
  try { st = await status(); } catch (e) { st = null; }
  if (st && !st[group].open) return res.status(409).json({ ok: false, error: 'full', groups: publicStatus(st) });
  if (st) {
    try {
      slot = await redis('INCR', 'nfpl:count:' + group);
      if (slot > st[group].cap) { await redis('DECR', 'nfpl:count:' + group); return res.status(409).json({ ok: false, error: 'full', groups: publicStatus(await status()) }); }
    } catch (e) { slot = null; }
  }
  const rollback = async () => { if (slot !== null) { try { await redis('DECR', 'nfpl:count:' + group); } catch (e) {} } };

  const id = 'NFPL-' + Math.random().toString(36).slice(2, 6).toUpperCase();
  const lines = [
    '🏆 <b>' + esc(team) + '</b>',
    'NEXFANGS PRO LIGUE · NEW REGISTRATION',
    '🆔 ' + id,
    '',
    '🌍 Country: ' + esc(country),
    '👥 Group: <b>' + group + '</b>' + (slot !== null ? ' · slot ' + slot + '/' + st[group].cap : ''),
    '📱 WhatsApp: ' + esc(wa),
    '💳 Payment: ' + esc(method) + ' · 3$ | 30 DH',
    '🧾 Payer / ref: ' + esc(ref),
    '',
    '<b>Players</b>'
  ];
  players.forEach((p, i) => lines.push((i + 1) + '. ' + esc(clip(p && p.n, 30)) + ' · ID ' + esc(clip(p && p.u, 14))));

  let r1;
  try {
    r1 = await fetch(TG + token + '/sendMessage', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chat_id: chat, text: lines.join('\n'), parse_mode: 'HTML', disable_web_page_preview: true })
    }).then(r => r.json());
  } catch (e) { await rollback(); return res.status(502).json({ ok: false, error: 'Telegram unreachable' }); }
  if (!r1 || !r1.ok) { await rollback(); return res.status(502).json({ ok: false, error: 'Telegram refused the message' }); }

  // photos: payment proof, team logo, players
  const imgs = [];
  const add = (data, caption) => { const im = parseImage(data); if (im) imgs.push({ ...im, caption }); };
  add(b.shot, '🧾 <b>Payment proof</b> · ' + esc(method) + ' · ' + esc(ref) + '\n🏆 ' + esc(team) + ' · ' + id);
  add(b.logo, '🛡 <b>Team logo</b>\n🏆 ' + esc(team) + ' · ' + id);
  players.forEach((p, i) => add(p && p.photo, '👤 <b>Player ' + (i + 1) + '</b>: ' + esc(clip(p && p.n, 30)) + ' · ID ' + esc(clip(p && p.u, 14)) + '\n🏆 ' + esc(team) + ' · ' + id));

  // one photo per message so every picture keeps its own caption
  let photos = true;
  for (const im of imgs) {
    try {
      const fd = new FormData();
      fd.append('chat_id', String(chat));
      fd.append('reply_to_message_id', String(r1.result.message_id));
      fd.append('photo', new Blob([im.buf], { type: im.type }), 'p.' + im.ext);
      fd.append('caption', im.caption);
      fd.append('parse_mode', 'HTML');
      const r2 = await fetch(TG + token + '/sendPhoto', { method: 'POST', body: fd }).then(r => r.json());
      if (!r2 || !r2.ok) photos = false;
    } catch (e) { photos = false; }
  }

  if (slot !== null && slot === st[group].cap) {
    try {
      await fetch(TG + token + '/sendMessage', { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ chat_id: chat, text: '🔴 Group ' + group + ' is now FULL (' + slot + '/' + st[group].cap + '). Send /panel to manage it.' }) });
    } catch (e) {}
  }
  return res.status(200).json({ ok: true, id, photos, slot });
};
