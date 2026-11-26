import {
  ActivityType, AuditLogEvent, Client, Events, GatewayIntentBits, Partials,
} from 'discord.js';
import { config } from '../config.js';
import { createLogger } from '../logger.js';
import { setClient } from './clientRef.js';
import { onBotJoin } from '../services/botJoinPipeline.js';
import { checkGuild, checkAllGuilds } from '../services/selfCheck.js';
import { seedDefaultKeywords, record } from '../services/securityService.js';
import { applyNickname } from '../services/nicknameService.js';
import { enforceEntitlements, startTrial, resolveEntitlement } from '../services/entitlementService.js';
import { syncAccess as syncRaidProtectorAccess } from '../services/raidprotector.js';
import { reinviteTokens, guildConfig, selfCheckState, botPermissions } from '../db/queries.js';
import { rememberGuild, rememberAll, onMemberRemoved, onGuildRemoved } from '../services/removalWatch.js';
import { checkAll as checkDriftAll, checkBot as checkDriftBot } from '../services/driftWatch.js';
import { onRoleUpdate, onRoleDelete, onSelfMemberUpdate } from '../services/tamperWatch.js';
import { onWebhookCreated } from '../services/webhookGuard.js';
import { onExternalAppMessage, fromUserInstalledApp } from '../services/externalAppGuard.js';
import { sendSetupGuide } from '../services/welcome.js';
import { announceIfOpened } from '../services/billingOpened.js';
import { drawDue, inviteNewGuild } from '../services/giveawayService.js';
import { enforceIntegrity } from '../services/integrityWatch.js';
import { sweepMissed, watchSessions } from '../services/missedJoins.js';
import { handleInteraction } from './commands/index.js';

const log = createLogger('bot');

const SWEEP_INTERVAL_MS = 5 * 60_000;

// Licences live in this bot's database, so this is the side that knows which
// servers hold one. RaidProtector uses that for its paid features, and for
// everything when its beta gate is on.
const syncBetaAccess = (client) =>
  syncRaidProtectorAccess(client, (guildId) => resolveEntitlement(guildId).licensed);

function setPresence(client) {
  try {
    client.user.setPresence({
      status: 'online',
      activities: [{
        name: 'botapprove',
        type: ActivityType.Custom,
        state: config.botStatus,
      }],
    });
    log.info('presence set', { status: config.botStatus });
  } catch (err) {
    log.warn('could not set presence', { err: err.message });
  }
}

export function createClient() {
  const client = new Client({
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMembers,
      GatewayIntentBits.GuildModeration,
      GatewayIntentBits.GuildMessages,
    ],
    partials: [Partials.GuildMember, Partials.User],
  });

  setClient(client);

  client.once(Events.ClientReady, async (c) => {
    log.info('logged in', {
      tag: c.user.tag,
      id: c.user.id,
      guilds: c.guilds.cache.size,
      paywall: config.paywall.enabled,
    });

    setPresence(c);

    rememberAll(c);

    // Before the slower startup checks, so a bot added while BotApprove was
    // down is not given extra minutes in the server while it checks itself.
    // The keywords have to be there first, or the gate would have none to use.
    for (const [, guild] of c.guilds.cache) seedDefaultKeywords(guild.id);
    await sweepMissed(c, { reason: 'startup' }).catch((err) =>
      log.error('missed join sweep failed', { err: err.message }));
    watchSessions(c);

    for (const [, guild] of c.guilds.cache) {
      await applyNickname(guild).catch(() => {});
      await checkGuild(guild, { reason: 'startup' }).catch((err) =>
        log.error('startup self-check failed', { guildId: guild.id, err: err.message }));
    }

    await enforceEntitlements(c).catch((err) =>
      log.error('entitlement sweep failed', { err: err.message }));

    // RaidProtector gates its beta on a licence it cannot see, so it is told.
    // Pushed on the same sweep as entitlements, and once at startup so a
    // restart of either process settles the two back into agreement.
    await syncBetaAccess(c).catch((err) =>
      log.error('beta access sync failed', { err: err.message }));

    // Only does anything the first time the instance boots with card payment
    // switched on after having been without it.
    await announceIfOpened(c).catch((err) =>
      log.error('billing announcement failed', { err: err.message }));

    setInterval(() => {
      const purged = reinviteTokens.purgeExpired();
      if (purged) log.info('expired re-invite tokens purged', { purged });
      checkAllGuilds(c, { reason: 'periodic' }).catch(() => {});
      checkDriftAll(c, { reason: 'periodic' }).catch(() => {});
      enforceEntitlements(c).catch(() => {});
      syncBetaAccess(c).catch(() => {});
      drawDue().catch((err) => log.error('giveaway draw sweep failed', { err: err.message }));
      enforceIntegrity('periodic').catch((err) =>
        log.error('integrity sweep failed', { err: err.message }));
    }, SWEEP_INTERVAL_MS).unref?.();
  });

  client.on(Events.GuildMemberAdd, async (member) => {
    if (!member.user.bot) return;
    if (member.id === client.user?.id) return;

    log.info('bot join detected', {
      guildId: member.guild.id,
      botId: member.id,
      tag: member.user.tag,
    });

    await onBotJoin(member).catch((err) =>
      log.error('unhandled pipeline rejection', { botId: member.id, err: err.message }));
  });

  client.on(Events.GuildCreate, async (guild) => {
    log.info('added to guild', { guildId: guild.id, name: guild.name, members: guild.memberCount });
    guildConfig.ensure(guild.id);
    rememberGuild(guild);
    seedDefaultKeywords(guild.id);

    // Baselines from a previous stint in this server are meaningless now.
    // Discord puts a re-added bot's managed role back at the bottom, so a role
    // position recorded before we left reads as a demotion and the self-check
    // reports an active compromise the moment someone re-invites us. Settings
    // and the whitelist are deliberately kept; only the baselines go.
    selfCheckState.clear(guild.id);
    botPermissions.clearGuild(guild.id);

    if (config.paywall.enabled && config.paywall.trialDays > 0) {
      const state = resolveEntitlement(guild.id);
      if (!state.licensed) await startTrial(guild.id, 'system').catch(() => {});
    }

    await checkGuild(guild, { reason: 'guild_create' }).catch(() => {});

    // Sent after the self-check so the guide can report where the role actually
    // sits rather than guessing.
    await sendSetupGuide(guild).catch((err) =>
      log.warn('setup guide failed', { guildId: guild.id, err: err.message }));

    await inviteNewGuild(guild).catch((err) =>
      log.warn('giveaway invite failed', { guildId: guild.id, err: err.message }));

    await record({
      guildId: guild.id,
      action: 'guild_join',
      severity: 'info',
      detail: { name: guild.name },
      mirror: false,
    });
  });

  client.on(Events.GuildMemberUpdate, async (oldMember, updated) => {
    if (updated.id === client.user?.id) {
      await onSelfMemberUpdate(oldMember, updated).catch((err) =>
        log.error('tamper response failed', { guildId: updated.guild.id, err: err.message }));
      await checkGuild(updated.guild, { reason: 'self_member_update' }).catch(() => {});
      return;
    }
    if (!updated.user.bot) return;
    if (oldMember.roles?.cache?.size === updated.roles.cache.size) return;
    await checkDriftBot(updated, { reason: 'role_change' }).catch(() => {});
  });

  client.on(Events.GuildRoleUpdate, async (oldRole, role) => {
    const me = role.guild.members.me;
    if (!me?.roles.cache.has(role.id)) return;
    await onRoleUpdate(oldRole, role).catch((err) =>
      log.error('tamper response failed', { guildId: role.guild.id, err: err.message }));
    await checkGuild(role.guild, { reason: 'role_update' }).catch(() => {});
  });

  client.on(Events.GuildRoleDelete, async (role) => {
    await onRoleDelete(role).catch((err) =>
      log.error('tamper response failed', { guildId: role.guild.id, err: err.message }));
  });

  client.on(Events.GuildAuditLogEntryCreate, async (entry, guild) => {
    if (entry?.action !== AuditLogEvent.WebhookCreate) return;
    await onWebhookCreated(guild, {
      webhookId: entry.targetId,
      name: entry.changes?.find((c) => c.key === 'name')?.new ?? null,
      channelId: entry.changes?.find((c) => c.key === 'channel_id')?.new ?? null,
      actor: entry.executor
        ? { id: entry.executor.id, tag: entry.executor.tag }
        : null,
    }).catch((err) =>
      log.error('webhook guard failed', { guildId: guild.id, err: err.message }));
  });

  client.on(Events.MessageCreate, async (message) => {
    if (!message.guild) return;
    if (!fromUserInstalledApp(message)) return;
    await onExternalAppMessage(message).catch((err) =>
      log.error('external app guard failed', { guildId: message.guild.id, err: err.message }));
  });

  client.on(Events.GuildMemberRemove, async (member) => {
    await onMemberRemoved(member).catch((err) =>
      log.error('removal actor capture failed', { err: err.message }));
  });

  client.on(Events.GuildDelete, async (guild) => {
    await onGuildRemoved(guild).catch((err) =>
      log.error('removal handling failed', { guildId: guild.id, err: err.message }));
  });

  client.on(Events.GuildUpdate, (oldGuild, newGuild) => {
    if (oldGuild.ownerId !== newGuild.ownerId || oldGuild.name !== newGuild.name) {
      rememberGuild(newGuild);
    }
  });

  client.on(Events.InteractionCreate, (interaction) => handleInteraction(interaction));

  client.on(Events.Error, (err) => log.error('client error', { err: err.message }));
  client.on(Events.Warn, (msg) => log.warn('client warning', { msg }));

  return client;
}

export async function startBot() {
  const client = createClient();
  await client.login(config.discord.token);
  return client;
}
