import test from 'node:test';
import assert from 'node:assert/strict';
import { ChannelType, Collection, MessageFlags, PermissionsBitField, PermissionFlagsBits as P } from 'discord.js';
import { AURUM_BOT_ID } from '../src/discord.mjs';
import { GUILD_ID, OWNER_ID } from '../src/onboarding.mjs';
import { createManualDestinations } from '../src/manual-destinations.mjs';

const publicId = '-1003998815839';
const privateId = '-1004471094115';
const discordId = '1040987039270707232';
const restrictedId = '1040987039270707233';
const messageId = '1040987039270707234';
const image = { name: 'gold.png', mime: 'image/png', bytes: Buffer.from([1, 2, 3]) };
const post = '42fc12ad-1fa0-42a8-88ae-57ab195efd83';
function response(result, status = 200) {
  return Response.json(status === 200 ? { ok: true, result } : { ok: false, error_code: status }, { status });
}

function fixture(settings = {}) {
  const calls = [];
  const messages = [];
  const chats = {
    [publicId]: { id: Number(publicId), username: 'AurumDeskk', type: 'channel' },
    [privateId]: { id: Number(privateId), type: 'supergroup',
      permissions: { can_send_messages: true, can_send_photos: true } }
  };
  const members = {
    [publicId]: { status: 'administrator', can_post_messages: true, user: { id: 11 } },
    [privateId]: { status: 'member', user: { id: 11 } }
  };
  async function fetchImpl(url, options) {
    const method = url.split('/').pop();
    const body = options.body instanceof FormData ? Object.fromEntries(options.body) : JSON.parse(options.body);
    calls.push({ method, body, options });
    if (method === 'getMe') return response({ id: 11, is_bot: true });
    if (method === 'getChat') return response(chats[body.chat_id]);
    if (method === 'getChatMember') return response(members[body.chat_id]);
    if (settings.telegramResponse) return settings.telegramResponse();
    return response({ chat: { id: Number(body.chat_id) }, message_id: 16 });
  }
  const everyone = { id: GUILD_ID };
  const me = { id: AURUM_BOT_ID, guild: { id: GUILD_ID } };
  const base = {
    id: discordId, guildId: GUILD_ID, type: ChannelType.GuildText, name: 'trade-reviews', rawPosition: 0,
    parent: { name: 'Gold' }, permissionOverwrites: { cache: new Collection() },
    permissionsFor(member) {
      return new PermissionsBitField(member === everyone ? [P.ViewChannel]
        : [P.ViewChannel, P.SendMessages, ...(settings.noAttachment ? [] : [P.AttachFiles])]);
    },
    async send(payload) {
      messages.push(payload);
      if (settings.discordResponse) return settings.discordResponse();
      return { channelId: this.id, id: messageId };
    }
  };
  const rooms = [
    base,
    { ...base, id: restrictedId, name: 'private', type: ChannelType.GuildAnnouncement, rawPosition: 1,
      permissionOverwrites: { cache: new Collection([['role', { deny: new PermissionsBitField([P.ViewChannel]) }]]) } },
    { ...base, id: '1040987039270707235', type: ChannelType.GuildVoice },
    { ...base, id: '1040987039270707236', guildId: '1040987039270707237' },
    { ...base, id: '1040987039270707238', permissionsFor: () => new PermissionsBitField([P.ViewChannel]) }
  ];
  const channels = new Collection(rooms.map(room => [room.id, room]));
  const guild = { id: GUILD_ID, ownerId: OWNER_ID, available: true, roles: { everyone, fetch: async () => ({}) },
    members: { fetchMe: async () => me }, channels: { fetch: async id => id ? channels.get(id) : channels } };
  const options = { client: { user: { id: AURUM_BOT_ID, bot: true } }, guild, telegramToken: 'mock',
    communityChatId: publicId, vipChatId: privateId, fetchImpl, ...settings.options };
  return { adapter: createManualDestinations(options), calls, messages, chats, members, channels, options };
}

test('discovers only writable Discord text rooms and verified Telegram identities', async () => {
  const { adapter } = fixture();
  assert.deepEqual((await adapter.list()).map(d => [d.id, d.audience]), [
    ['telegram-community', 'Public'], ['telegram-vip', 'VIP'],
    ['discord-' + discordId, 'Server members'], ['discord-' + restrictedId, 'Restricted']
  ]);
});

test('Telegram audience changes, wrong IDs or insufficient permission are rejected before posting', async () => {
  const { adapter, chats, calls, members } = fixture();
  chats[privateId].linked_chat_id = Number(publicId);
  chats[publicId].username = 'AnotherChannel';
  assert.equal((await adapter.list()).filter(d => d.platform === 'telegram').length, 0);
  assert.equal((await adapter.send('telegram-vip', { text: 'private' }, post)).status, 'failed');
  delete chats[privateId].linked_chat_id;
  chats[privateId].active_usernames = ['someone'];
  assert.equal((await adapter.send('telegram-vip', { text: 'private' }, post)).status, 'failed');
  delete chats[privateId].active_usernames;
  chats[privateId].permissions.can_send_photos = false;
  assert.equal((await adapter.send('telegram-vip', { text: 'photo', photo: image }, post)).status, 'failed');
  chats[publicId].username = 'AurumDeskk';
  members[publicId].can_post_messages = false;
  assert.equal((await adapter.send('telegram-community', { text: 'public' }, post)).status, 'failed');
  members[publicId].can_post_messages = true;
  members[publicId].user.id = 12;
  assert.equal((await adapter.send('telegram-community', { text: 'public' }, post)).status, 'failed');
  assert.ok(calls.every(call => !call.method.startsWith('send')));
  const mismatch = fixture({ options: { vipChatId: publicId } });
  assert.equal((await mismatch.adapter.send('telegram-vip', { text: 'private' }, post)).status, 'failed');
  assert.equal(mismatch.calls.length, 0);
});

test('Telegram uses literal captions with native media and correct public and member-only receipt links', async () => {
  const { adapter, calls } = fixture();
  const text = 'Gold \n**Literal** https://example.com/a?b=c&d=e';
  const sendText = await adapter.send('telegram-community', { text }, post);
  const sendPhoto = await adapter.send('telegram-vip', { text, photo: image }, post);
  assert.deepEqual(sendText, { status: 'sent', link: 'https://t.me/AurumDeskk/16', detail: 'Published' });
  assert.equal(sendPhoto.link, 'https://t.me/c/4471094115/16');
  const requests = calls.filter(call => call.method.startsWith('send'));
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[0].body, { chat_id: publicId, text, link_preview_options: { is_disabled: true } });
  assert.equal(requests[1].body.caption, text);
  assert.equal(requests[1].body.photo.name, image.name);
  assert.deepEqual(Buffer.from(await requests[1].body.photo.arrayBuffer()), image.bytes);
  assert.equal(requests[1].body.parse_mode, undefined);
});

test('Discord disables mentions and link cards, escapes literal formatting and binds its nonce to the destination', async () => {
  const { adapter, messages } = fixture();
  const text = '**Gold** @everyone\nhttps://example.com/x_y?a=b&c=d';
  const first = await adapter.send('discord-' + discordId, { text, photo: image }, post);
  assert.equal(first.link, 'https://discord.com/channels/' + GUILD_ID + '/' + discordId + '/' + messageId);
  await adapter.send('discord-' + discordId, { text, photo: image }, post);
  await adapter.send('discord-' + restrictedId, { text, photo: image }, post);
  assert.equal(messages[0].content, '\\*\\*Gold\\*\\* @everyone\nhttps://example.com/x_y?a=b&c=d');
  assert.deepEqual(messages[0].allowedMentions.parse, []);
  assert.deepEqual(messages[0].files[0].attachment, image.bytes);
  assert.equal(messages[0].flags, MessageFlags.SuppressEmbeds);
  assert.equal(messages[0].enforceNonce, true);
  assert.equal(messages[0].nonce, messages[1].nonce);
  assert.notEqual(messages[0].nonce, messages[2].nonce);
});

test('bad destinations, disabled attachment permission, long text and wrong bot never send', async () => {
  const { adapter, messages, calls, options } = fixture({ noAttachment: true });
  for (const [id, input] of [
    ['external', { text: 'hello' }], ['discord-1040987039270707236', { text: 'hello' }],
    ['discord-' + discordId, { text: 'pic', photo: image }], ['discord-' + discordId, { text: '*'.repeat(1001) }],
    ['telegram-vip', { text: 'x'.repeat(1025), photo: image }], ['telegram-community', { text: 'x'.repeat(4097) }]
  ]) assert.equal((await adapter.send(id, input, post)).status, 'failed');
  options.client.user.id = GUILD_ID;
  assert.equal((await adapter.send('discord-' + discordId, { text: 'bad' }, post)).status, 'failed');
  assert.equal(messages.length, 0);
  assert.ok(calls.every(call => !call.method.startsWith('send')));
});

test('explicit provider rejection is retryable, but lost or wrong receipts have unknown delivery', async () => {
  for (const [expected, telegramResponse, discordResponse] of [
    ['failed', () => response(null, 403), () => { throw Object.assign(new Error(), { status: 403 }); }],
    ['unknown', () => response(null, 500), () => { throw Object.assign(new Error(), { status: 503 }); }],
    ['unknown', () => { throw new Error('socket lost'); }, () => { throw new Error('network'); }],
    ['unknown', () => response({ chat: { id: Number(privateId) }, message_id: 3 }), () => ({})]
  ]) {
    const { adapter } = fixture({ telegramResponse, discordResponse });
    assert.equal((await adapter.send('telegram-community', { text: 'A' }, post)).status, expected);
    assert.equal((await adapter.send('discord-' + discordId, { text: 'A' }, post)).status, expected);
  }
});
