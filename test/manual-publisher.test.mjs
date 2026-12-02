import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startManualPublisher } from '../src/manual-publisher.mjs';

const key = 'local-test-key-which-is-never-used-outside-tests';
const targets = ['telegram-community','telegram-vip','discord-12345678901234567'];
const caption = { text:'London session\nhttps://my.roboforex.com/en/?a=vlbl', photo:null };
const ok = { status:'sent', link:'https://t.me/AurumDeskk/5', detail:'Published' };

async function fixture(t, send) {
  const dataDir = await mkdtemp(join(tmpdir(),'aurum-manual-'));
  const config = { dataDir, key, destinations: { list:async () => [{ id:targets[0], audience:'Public' }], send } };
  let gateway = await startManualPublisher(config);
  t.after(async () => { await gateway.close(); await rm(dataDir,{recursive:true,force:true}); });
  async function call(path, body, token=key) {
    const response = await fetch('http://127.0.0.1:' + gateway.port + path,{
      method:body === undefined ? 'GET' : 'POST',
      headers:{ authorization:'Bearer ' + token,'content-type':'application/json' },
      body:body === undefined ? undefined : JSON.stringify(body)
    });
    return { code:response.status, result:await response.json() };
  }
  const id = randomUUID();
  return { call, id, deliver:(index,body) => call('/v1/posts/' + id + '/deliveries/' + targets[index],body),
    restart:async () => { await gateway.close(); gateway = await startManualPublisher(config); } };
}

test('key required, malformed requests rejected, image-only posts accepted',async t => {
  const seen = [];
  const { call,deliver,id } = await fixture(t,async (target,data) => { seen.push(data); return ok; });
  assert.equal((await call('/v1/destinations',undefined,'bad')).code,401);
  assert.equal((await call('/v1/destinations')).result.destinations[0].audience,'Public');
  assert.equal((await call('/v1/posts/'+id+'/deliveries/other',caption)).code,404);
  assert.equal((await deliver(0)).result.status,'missing');
  assert.equal((await deliver(0,{text:' '})).code,400);
  assert.equal((await deliver(0,{text:'A'.repeat(4097)})).code,400);
  const photo = {name:'card.png',mime:'image/png',base64:'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Zl1sAAAAASUVORK5CYII='};
  assert.equal((await deliver(0,{text:'X'.repeat(1025),photo})).code,400);
  assert.equal((await deliver(0,{text:'',photo:{...photo,base64:'__bad__'}})).code,400);
  assert.equal((await deliver(0,{text:'',photo:{...photo,name:'a/b.png'}})).code,400);
  assert.equal((await deliver(0,{text:'',photo})).result.status,'sent');
  assert.equal(seen.length,1);
  assert.equal(seen[0].photo.bytes.toString('base64'),photo.base64);
});

test('confirmed receipt survives restart, definite failure retries independently and frozen content is immutable',async t => {
  const counts = new Map();
  const { deliver,restart } = await fixture(t,async (target,data) => {
    assert.deepEqual(data,caption);
    const count = (counts.get(target) || 0) + 1;
    counts.set(target,count);
    return target === targets[1] && count === 1 ? {status:'failed',detail:'Denied'} : ok;
  });
  assert.deepEqual((await deliver(0,caption)).result,ok);
  assert.equal((await deliver(1,caption)).result.status,'failed');
  await restart();
  assert.deepEqual((await deliver(0)).result,ok);
  assert.deepEqual((await deliver(0,caption)).result,ok);
  assert.equal((await deliver(2,{text:'Changed',photo:null})).code,409);
  assert.equal((await deliver(1,caption)).result.status,'sent');
  assert.equal(counts.get(targets[0]),1);
  assert.equal(counts.get(targets[1]),2);
});

test('overlapping requests and an unconfirmed platform response never redispatch',async t => {
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  let count = 0;
  const { deliver,restart } = await fixture(t,async () => {
    count++; started.resolve(); await release.promise; throw new Error('simulated dropped acknowledgement');
  });
  const first = deliver(0,caption);
  await started.promise;
  assert.equal((await deliver(0)).result.status,'sending');
  assert.equal((await deliver(0,caption)).result.status,'sending');
  release.resolve();
  assert.equal((await first).result.status,'unknown');
  await restart();
  assert.equal((await deliver(0,caption)).result.status,'unknown');
  assert.equal(count,1);
});
