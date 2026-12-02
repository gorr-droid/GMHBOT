import { createHash, timingSafeEqual } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const imageLimit = 8 * 1024 * 1024;
const bodyLimit = 4 * Math.ceil(imageLimit / 3) + 32 * 1024;
const missing = { status: 'missing', link: null, detail: 'No delivery was recorded.' };
const uncertain = 'Delivery could not be confirmed. Check the destination before sending anything again.';
const route = /^\/v1\/posts\/([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\/deliveries\/(telegram-community|telegram-vip|discord-[1-9]\d{16,19})$/i;

function problem(code, message) {
  return Object.assign(new Error(message), { httpCode: code });
}

function digest(value) {
  return createHash('sha256').update(value).digest();
}

async function parsePost(req, target) {
  if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json')
    throw problem(415, 'Use a JSON post.');
  if (Number(req.headers['content-length']) > bodyLimit) throw problem(413, 'Image or caption is too large.');
  const chunks = [];
  let length = 0;
  for await (const chunk of req) {
    length += chunk.length;
    if (length > bodyLimit) throw problem(413, 'Image or caption is too large.');
    chunks.push(chunk);
  }
  let body;
  try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw problem(400, 'Invalid JSON.'); }
  if (!body || typeof body.text !== 'string') throw problem(400, 'A text field is required.');
  const { text } = body;
  const limit = target.startsWith('discord-') ? 2000 : body.photo ? 1024 : 4096;
  if (text.length > limit) throw problem(400, 'Caption exceeds the destination limit of ' + limit + ' characters.');
  let photo = null;
  if (body.photo != null) {
    const { name, mime, base64 } = body.photo;
    if (typeof name !== 'string' || !name.trim() || name.length > 255 || /[\\/\x00-\x1f\x7f]/.test(name))
      throw problem(400, 'Invalid image filename.');
    if (!['image/jpeg', 'image/png'].includes(mime) || typeof base64 !== 'string' || base64.length > 4 * Math.ceil(imageLimit / 3))
      throw problem(400, 'Choose a JPEG or PNG of up to 8 MiB.');
    const bytes = Buffer.from(base64, 'base64');
    const magic = mime === 'image/png' ? '89504e470d0a1a0a' : 'ffd8ff';
    if (bytes.length > imageLimit || bytes.toString('base64') !== base64 || !bytes.subarray(0, magic.length / 2).equals(Buffer.from(magic,'hex')))
      throw problem(400, 'Image contents do not match the selected JPEG or PNG.');
    photo = { name, mime, bytes };
  }
  if (!text.trim() && !photo) throw problem(400, 'Add text or a photo.');
  const fingerprint = digest(JSON.stringify([text, photo?.name, photo?.mime, photo && digest(photo.bytes).toString('hex')])).toString('hex');
  return { payload: { text, photo }, fingerprint };
}

function openLedger(dataDir) {
  mkdirSync(dataDir, { recursive: true });
  const db = new DatabaseSync(join(dataDir, 'manual-publisher.sqlite'));
  db.exec(`PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
    CREATE TABLE IF NOT EXISTS manual_posts(id TEXT PRIMARY KEY, digest TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS manual_deliveries(post_id TEXT NOT NULL, target TEXT NOT NULL,
      status TEXT NOT NULL, link TEXT, detail TEXT NOT NULL, PRIMARY KEY(post_id,target));`);
  const receipt = db.prepare('SELECT status,link,detail FROM manual_deliveries WHERE post_id=? AND target=?');
  const post = db.prepare('SELECT digest FROM manual_posts WHERE id=?');
  const addPost = db.prepare('INSERT INTO manual_posts(id,digest) VALUES(?,?)');
  const book = db.prepare(`INSERT INTO manual_deliveries VALUES(?,?,'unknown',NULL,?)
    ON CONFLICT(post_id,target) DO UPDATE SET status='unknown',link=NULL,detail=excluded.detail`);
  const finish = db.prepare('UPDATE manual_deliveries SET status=?,link=?,detail=? WHERE post_id=? AND target=?');
  return {
    read: (id, target) => receipt.get(id,target) || missing,
    reserve(id, target, fingerprint) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const existing = post.get(id);
        if (existing && existing.digest !== fingerprint) throw problem(409, 'This post has already been saved with different content.');
        if (!existing) addPost.run(id,fingerprint);
        const current = receipt.get(id,target);
        const replay = current && current.status !== 'failed';
        // A crash between dispatch and acknowledgement must never cause a duplicate.
        if (!replay) book.run(id,target,uncertain);
        db.exec('COMMIT');
        return replay ? current : null;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
    record(id, target, result) {
      finish.run(result.status,result.link,result.detail,id,target);
    },
    close: () => db.close()
  };
}

export async function startManualPublisher({ key, dataDir, destinations, port = 0, host = '127.0.0.1' }) {
  if (typeof key !== 'string' || key.trim() !== key || key.length < 32)
    throw new Error('AURUM_PUBLISHER_KEY requires a dedicated secret of 32 or more characters.');
  const expected = digest('Bearer ' + key);
  const ledger = openLedger(dataDir);
  const sending = new Set();
  const progress = { status:'sending', link:null, detail:'Waiting for the platform to confirm.' };

  async function handle(req) {
    if (!timingSafeEqual(expected, digest(req.headers.authorization || ''))) throw problem(401, 'Publisher connection key was rejected.');
    if (req.url === '/v1/destinations' && req.method === 'GET') return { destinations: await destinations.list() };
    const match = route.exec(req.url || '');
    if (!match) throw problem(404, 'Unknown publisher destination or route.');
    const [, id, target] = match.map(s => s.toLowerCase());
    const slot = id + '/' + target;
    if (req.method === 'GET') return sending.has(slot) ? progress : ledger.read(id,target);
    if (req.method !== 'POST') throw problem(405, 'Use GET or POST.');
    const { payload, fingerprint } = await parsePost(req,target);
    const recorded = ledger.reserve(id,target,fingerprint);
    if (recorded) return sending.has(slot) ? progress : recorded;
    sending.add(slot);
    try {
      let result;
      try { result = await destinations.send(target,payload,id); }
      catch { /* The provider may already have accepted the post. */ }
      if (!result || !['sent','failed','unknown'].includes(result.status))
        result = { status:'unknown', link:null, detail:uncertain };
      const clean = { status:result.status, link:result.link || null, detail:result.detail || '' };
      ledger.record(id,target,clean);
      return clean;
    } finally { sending.delete(slot); }
  }
  let active = 0;
  let drained;
  let closing = false;
  function reply(res, code, body) {
    if (res.destroyed) return;
    res.writeHead(code, { 'Content-Type':'application/json; charset=utf-8', 'Cache-Control':'no-store', 'X-Content-Type-Options':'nosniff' });
    res.end(JSON.stringify(body));
  }
  const server = createServer({ headersTimeout:15000, requestTimeout:90000 }, async (req,res) => {
    if (closing || active >= 12) return reply(res,503,{error:'Publisher busy. Check delivery status, then retry.'});
    active++;
    try { reply(res,200,await handle(req)); }
    catch (error) { reply(res,error.httpCode || 503,{ error:error.httpCode ? error.message : 'Publisher service temporarily unavailable.' }); }
    finally { if (--active === 0) drained?.(); }
  });
  try {
    await new Promise((ok,fail) => {
      server.once('error',fail);
      server.listen(port,host,() => { server.off('error',fail); ok(); });
    });
  } catch (error) { ledger.close(); throw error; }
  return { port:server.address().port, async close() {
    closing = true;
    const pending = active ? new Promise(ok => { drained = ok; }) : Promise.resolve();
    await Promise.all([pending,new Promise(ok => server.close(ok))]);
    ledger.close();
  }};
}
