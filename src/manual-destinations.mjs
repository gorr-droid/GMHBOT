import { createHash } from 'node:crypto';
import { ChannelType, MessageFlags, PermissionFlagsBits as P } from 'discord.js';
import { AURUM_BOT_ID } from './discord.mjs';
import { GUILD_ID, assertServer, snowflake } from './onboarding.mjs';

const COMMUNITY = '-1003998815839';
const VIP = '-1004471094115';
const TELEGRAM = {
  'telegram-community': { id: COMMUNITY, label: 'Telegram Community · @AurumDeskk', audience: 'Public' },
  'telegram-vip': { id: VIP, label: 'Telegram VIP · Aurum Desk VIP', audience: 'VIP' }
};
const failed = detail => ({ status: 'failed', link: null, detail });
const unknown = platform => ({
  status: 'unknown', link: null, detail: platform + ' did not confirm delivery. Check the destination before sending again.'
});
const sent = link => ({ status: 'sent', link, detail: 'Published' });

// Keep ordinary HTTPS links clickable, render formatting characters literally and disable generated link cards.
function discordText(text) {
  return text.replace(/https?:\/\/[^\s<>()\[\]\\*`|]+|[\\*`_~|\[\]<>]|^(?: {0,3}(?:-# |#{1,3}|[-+] |\d+[.)] ))/gim, token => {
    if (/^https?:\/\//i.test(token)) return token;
    return token.replace(/[^\s\d]/g, character => '\\' + character);
  });
}

function canPost(channel, me, photo = false) {
  if (channel?.guildId !== GUILD_ID || !snowflake(channel.id)) return false;
  if (![ChannelType.GuildText, ChannelType.GuildAnnouncement].includes(channel.type)) return false;
  const permissions = [P.ViewChannel, P.SendMessages];
  if (photo) permissions.push(P.AttachFiles);
  return channel.permissionsFor(me)?.has(permissions) === true;
}

function discordAudience(channel, everyone) {
  // A role/member-specific deny can hide the channel even when @everyone has ViewChannel.
  const deniesView = channel.permissionOverwrites.cache.some(overwrite => overwrite.deny.has(P.ViewChannel, false));
  return channel.permissionsFor(everyone)?.has(P.ViewChannel) && !deniesView ? 'Server members' : 'Restricted';
}

function validChat(chat, target) {
  if (!Number.isSafeInteger(chat?.id) || String(chat.id) !== target.id) return false;
  if (target.id === COMMUNITY) return chat.type === 'channel' && chat.username?.toLowerCase() === 'aurumdeskk';
  return chat.type === 'supergroup' && !chat.username && !chat.active_usernames?.length && !chat.linked_chat_id;
}

function telegramWritable(chat, member, photo) {
  if (member.status === 'creator') return true;
  if (chat.type === 'channel') return member.status === 'administrator' && member.can_post_messages === true;
  if (member.status === 'administrator') return true;
  const permissions = member.status === 'restricted' && member.is_member ? member
    : member.status === 'member' ? chat.permissions : null;
  return permissions?.can_send_messages === true && (!photo || permissions.can_send_photos === true);
}

function rejection(platform, code) {
  if (code === 429) return failed(platform + ' is rate limiting. Wait before retrying.');
  if (code === 403 || code === 401) return failed(platform + ' denied permission to publish.');
  if (code === 404) return failed(platform + ' could not find this destination.');
  if (code === 413) return failed(platform + ' rejected the attachment size.');
  return failed(platform + ' rejected the post (HTTP ' + code + ').');
}

function definitiveRejection(code) {
  return Number.isInteger(code) && code >= 400 && code < 500 && code !== 408;
}

export function createManualDestinations({
  client, guild, telegramToken, communityChatId = COMMUNITY, vipChatId = VIP, fetchImpl = fetch
}) {
  async function discordMember() {
    assertServer(guild);
    if (client?.user?.id !== AURUM_BOT_ID || client.user.bot !== true) throw new Error('Unverified Discord bot.');
    const [me] = await Promise.all([guild.members.fetchMe({ force: true }), guild.roles.fetch()]);
    if (me?.id !== AURUM_BOT_ID || me.guild?.id !== GUILD_ID) throw new Error('Unverified Discord member.');
    return me;
  }

  async function telegramCall(method, body) {
    const multipart = body instanceof FormData;
    const response = await fetchImpl('https://api.telegram.org/bot' + telegramToken + '/' + method, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(20000),
      headers: multipart ? undefined : { 'content-type': 'application/json' },
      body: multipart ? body : JSON.stringify(body)
    });
    const data = await response.json();
    if (!response.ok || data?.ok !== true) {
      const error = new Error('Telegram request was not acknowledged.');
      if (data?.ok === false && data.error_code === response.status) error.status = response.status;
      throw error;
    }
    return data.result;
  }

  async function verifyTelegram(target, photo = false) {
    const configured = target.id === COMMUNITY ? communityChatId : vipChatId;
    if (!telegramToken || String(configured) !== target.id) throw new Error('Unconfigured Telegram destination.');
    const [chat, bot] = await Promise.all([
      telegramCall('getChat', { chat_id: target.id }), telegramCall('getMe', {})
    ]);
    if (!validChat(chat, target) || !bot?.is_bot || !Number.isSafeInteger(bot.id) || bot.id <= 0) {
      throw new Error('Unverified Telegram destination.');
    }
    const member = await telegramCall('getChatMember', { chat_id: target.id, user_id: bot.id });
    if (member?.user?.id !== bot.id || !telegramWritable(chat, member, photo)) throw new Error('Cannot post here.');
  }

  async function discordList() {
    const me = await discordMember();
    const channels = await guild.channels.fetch();
    return Array.from(channels.values()).filter(channel => canPost(channel, me))
      .sort((a, b) => a.rawPosition - b.rawPosition || a.name.localeCompare(b.name) || a.id.localeCompare(b.id))
      .map(channel => ({
        id: 'discord-' + channel.id,
        label: (channel.parent?.name ? channel.parent.name + ' / ' : '') + '#' + channel.name,
        platform: 'discord', audience: discordAudience(channel, guild.roles.everyone)
      }));
  }

  async function list() {
    const telegramRooms = Object.entries(TELEGRAM).map(async ([id, target]) => {
      await verifyTelegram(target);
      return [{ id, label: target.label, platform: 'telegram', audience: target.audience }];
    });
    const lists = await Promise.allSettled([...telegramRooms, discordList()]);
    return lists.flatMap(result => result.status === 'fulfilled' ? result.value : []);
  }

  async function sendDiscord(id, text, photo, postId) {
    if (!snowflake(id)) return failed('Unknown Discord destination.');
    const content = discordText(text);
    if (content.length > 2000) return failed('Discord allows 2,000 characters including escaped formatting.');
    let channel;
    try {
      const me = await discordMember();
      channel = await guild.channels.fetch(id, { force: true });
      if (channel?.id !== id || !canPost(channel, me, Boolean(photo))) return failed('The bot cannot publish this post in that room.');
    } catch { return failed('Could not verify this Discord room and its posting permissions.'); }
    const nonce = createHash('sha256').update(postId + ':' + id).digest('hex').slice(0, 24);
    const options = {
      content, nonce, enforceNonce: true, flags: MessageFlags.SuppressEmbeds,
      allowedMentions: { parse: [], users: [], roles: [], repliedUser: false }
    };
    if (photo) options.files = [{ attachment: photo.bytes, name: photo.name }];
    try {
      const message = await channel.send(options);
      if (message?.channelId !== id || !snowflake(message.id)) return unknown('Discord');
      return sent('https://discord.com/channels/' + GUILD_ID + '/' + id + '/' + message.id);
    } catch (error) {
      return definitiveRejection(error?.status) ? rejection('Discord', error.status) : unknown('Discord');
    }
  }

  async function sendTelegram(target, text, photo) {
    if (text.length > (photo ? 1024 : 4096)) return failed('Telegram allows ' + (photo ? '1,024 caption' : '4,096 message') + ' characters.');
    try { await verifyTelegram(target, Boolean(photo)); }
    catch { return failed('Could not verify this Telegram chat, its privacy and the bot’s posting permissions.'); }
    let body;
    if (photo) {
      body = new FormData();
      body.set('chat_id', target.id);
      body.set('caption', text);
      body.set('photo', new Blob([photo.bytes], { type: photo.mime }), photo.name);
    } else {
      body = { chat_id: target.id, text, link_preview_options: { is_disabled: true } };
    }
    try {
      const message = await telegramCall(photo ? 'sendPhoto' : 'sendMessage', body);
      if (String(message?.chat?.id) !== target.id || !Number.isSafeInteger(message.message_id) || message.message_id <= 0) {
        return unknown('Telegram');
      }
      const path = target.id === COMMUNITY ? 'AurumDeskk' : 'c/' + target.id.slice(4);
      return sent('https://t.me/' + path + '/' + message.message_id);
    } catch (error) {
      return definitiveRejection(error?.status) ? rejection('Telegram', error.status) : unknown('Telegram');
    }
  }

  async function send(targetId, { text, photo }, postId) {
    if (typeof text !== 'string' || (!text.trim() && !photo) || typeof postId !== 'string' || !postId) return failed('Invalid post.');
    if (photo && (!Buffer.isBuffer(photo.bytes) || !photo.bytes.length || typeof photo.mime !== 'string'
      || typeof photo.name !== 'string' || !photo.name || /[\x00-\x1f\\/]/.test(photo.name))) return failed('Invalid photo.');
    if (Object.hasOwn(TELEGRAM, targetId)) return sendTelegram(TELEGRAM[targetId], text, photo);
    if (typeof targetId === 'string' && targetId.startsWith('discord-')) return sendDiscord(targetId.slice(8), text, photo, postId);
    return failed('Unknown destination.');
  }
  return { list, send };
}
