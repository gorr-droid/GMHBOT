import { Events, PermissionFlagsBits as P } from 'discord.js';
import { GUILD_ID, assertServer, snowflake } from './onboarding.mjs';

// Original staff-dispatch room used by GMHBOT for member departures.
export const STAFF_DISPATCH_ID = '1546088909702824067';

function relativeTime(milliseconds) {
  return Number.isFinite(milliseconds) && milliseconds > 0
    ? '<t:' + Math.floor(milliseconds / 1000) + ':R>' : 'Unknown';
}

function departureCard(member) {
  const knownRoles = member.roles.cache.filter(role => role.id !== member.guild.id).map(role => role.name);
  const roles = knownRoles.length ? knownRoles.join(', ') : member.partial ? 'Unknown' : 'None';
  const embed = {
    title: '🚪 Member Left / Disconnected', color: 0xe74c3c,
    thumbnail: { url: member.user.displayAvatarURL() },
    fields: [
      { name: 'User', value: member.user.tag + ' (`' + member.id + '`)', inline: false },
      { name: 'Joined Server', value: relativeTime(member.joinedTimestamp), inline: true },
      { name: 'Account Created', value: relativeTime(member.user.createdTimestamp), inline: true },
      { name: 'Assigned Roles', value: '```text\n' + roles.replaceAll('`','ˋ').slice(0,1008) + '\n```', inline: false }
    ],
    footer: { text: 'Total Members: ' + member.guild.memberCount },
    timestamp: new Date().toISOString()
  };
  return { embeds: [embed], allowedMentions: { parse: [] } };
}

export async function verifyDepartureDestination(guild) {
  assertServer(guild);
  const channel = await guild.channels.fetch(STAFF_DISPATCH_ID);
  if (channel?.id !== STAFF_DISPATCH_ID || channel.guildId !== GUILD_ID || !channel.isSendable())
    throw new Error('Original staff-dispatch channel is unavailable.');
  if (!channel.permissionsFor(guild.members.me)?.has([P.ViewChannel,P.SendMessages,P.EmbedLinks]))
    throw new Error('Missing View Channel, Send Messages or Embed Links in the original staff channel.');
  return channel;
}

export function installDepartureAlerts(client, afterVerification) {
  client.on(Events.GuildMemberRemove, member => {
    if (member.guild.id !== GUILD_ID || !snowflake(member.id)) return;
    return afterVerification(async () => {
      const channel = await verifyDepartureDestination(member.guild);
      await channel.send(departureCard(member));
    }, () => console.error('Discord departure alert delivery was not confirmed in the original staff channel.'));
  });
}
