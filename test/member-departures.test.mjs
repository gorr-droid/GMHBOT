import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempDisposableSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client, Events, GatewayIntentBits, Partials, Status } from 'discord.js';
import { AURUM_BOT_ID, startDiscord } from '../src/discord.mjs';
import { GUILD_ID, OWNER_ID } from '../src/onboarding.mjs';

const staffId = '1546088909702824067';

test('the verified listener sends the original staff card for cached and uncached departures', async t => {
  const directory = mkdtempDisposableSync(join(tmpdir(), 'aurum-departures-'));
  const payloads = [], lookups = [];
  const roleId = '992000000000000111';
  const staff = {
    id:staffId, guildId:GUILD_ID, type:0,
    isSendable:() => true, permissionsFor:() => ({has:() => true}),
    send:async payload => { payloads.push(payload); }
  };
  let guild, client;
  t.mock.method(Client.prototype, 'login', async function () {
    this.user = this.users._add({id:AURUM_BOT_ID, bot:true, username:'fixture-bot', discriminator:'0'});
    guild = this.guilds._add({id:GUILD_ID, owner_id:OWNER_ID, name:'Test guild', member_count:8, channels:[]});
    guild.roles.cache.set(GUILD_ID,{id:GUILD_ID,name:'@everyone'});
    guild.roles.cache.set(roleId,{id:roleId,name:'Member'});
    guild.channels.fetch = async id => {
      if (id === undefined) return new Map([[staff.id,staff]]);
      lookups.push(id);
      return id === staff.id ? staff : null;
    };
    this.guilds.fetch = async () => guild;
    this.emit(Events.ClientReady, this);
  });
  try {
    client = await startDiscord({token:'offline-test',dataDir:directory.path});
    assert.ok(client.options.intents.has(GatewayIntentBits.GuildMembers));
    assert.ok(client.options.partials.includes(Partials.GuildMember));
    assert.equal(client.listenerCount(Events.GuildMemberRemove),1);
    const user = n => ({id:'99200000000000000' + n,username:'fixture' + n,discriminator:'0',bot:false,avatar:null});
    const joined = '2026-01-03T08:00:00Z';
    guild.members._add({user:user(1), roles:[roleId], joined_at:joined});
    guild.members._add({user:user(2), roles:[], joined_at:joined});
    assert.equal(guild.members.cache.has(user(3).id),false);
    for (const n of [1,2,3]) {
      // Exercise the real gateway action: emitting manually would hide the uncached-member bug.
      const { member } = client.actions.GuildMemberRemove.handle({guild_id:GUILD_ID,user:user(n)},{status:Status.Ready});
      assert.equal(member.partial,n === 3);
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(payloads.length,n);
      const payload = payloads.at(-1), embed = payload.embeds[0];
      assert.equal(embed.title,'🚪 Member Left / Disconnected');
      assert.deepEqual(payload.allowedMentions,{parse:[]});
      const fields = Object.fromEntries(embed.fields.map(f => [f.name,f.value]));
      assert.ok(fields.User.includes(user(n).id));
      assert.ok(fields.User.includes(user(n).username));
      assert.match(fields['Account Created'],/^<t:\d+:R>$/);
      assert.equal(fields['Joined Server'],n === 3 ? 'Unknown' : '<t:' + Date.parse(joined)/1000 + ':R>');
      assert.ok(fields['Assigned Roles'].includes(['Member','None','Unknown'][n-1]));
      assert.equal(embed.footer.text,'Total Members: ' + (8-n));
    }
    assert.ok(lookups.length >= 3);
    assert.ok(lookups.every(id => id === staffId));
  } finally {
    await client?.destroy();
    directory.remove();
  }
});
