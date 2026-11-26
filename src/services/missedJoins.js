/**
 * Bots that joined while BotApprove was not watching: the process down for a
 * deploy or a crash, or the gateway session lost and started over, which drops
 * the joins in between instead of replaying them. Each one is put through the
 * same gate as a live join, so a nuke bot added during an outage is not let in
 * by the outage.
 *
 * Only bots that arrived after the last moment BotApprove knew it was watching,
 * and after BotApprove itself joined that server. Bots that were there before
 * it was added are left alone, as they always have been. Anything on the
 * whitelist is skipped too: running an approved bot whose name matches a
 * keyword back through the gate would kick it.
 *
 * With no record of when it last watched, nothing is swept. Reading a missing
 * record as "everything is new" would kick every bot in every server.
 */
import { Events, Status } from 'discord.js';
import { instanceState, whitelist } from '../db/queries.js';
import { onBotJoin } from './botJoinPipeline.js';
import { record } from './securityService.js';
import { createLogger } from '../logger.js';

const log = createLogger('missed-joins');

export const KEY = 'watching_until';
const BEAT_MS = 60_000;
// Longer than a beat, so a bot that joined just before the gap is looked at
// again rather than falling between the last beat and the outage.
export const MARGIN_MS = 2 * 60_000;

// True once the current gateway session has been swept. Until then the gap is
// still open and the last good moment must not be moved forward.
let watching = false;

export function heartbeat(now = Date.now()) {
  if (watching) instanceState.set(KEY, String(now));
}

export function lastWatched() {
  const value = Number(instanceState.get(KEY));
  return Number.isFinite(value) && value > 0 ? value : null;
}

export function missedBots(guild, since, selfId) {
  const arrived = guild.members.me?.joinedTimestamp ?? null;
  if (!arrived) return [];
  return [...guild.members.cache.values()].filter((m) => m.user?.bot
    && m.id !== selfId
    && m.joinedTimestamp
    && m.joinedTimestamp >= since
    && m.joinedTimestamp >= arrived
    && !whitelist.has(guild.id, m.id));
}

export async function sweepMissed(client, { reason, now = Date.now(), gate = onBotJoin } = {}) {
  const last = lastWatched();
  if (!last) {
    log.info('no record of when it last watched, so nothing to catch up', { reason });
    watching = true;
    heartbeat(now);
    return { checked: 0, gated: 0, skipped: 'no_record' };
  }

  const since = last - MARGIN_MS;
  let checked = 0;
  let gated = 0;
  const unchecked = [];

  for (const guild of client.guilds.cache.values()) {
    try {
      await guild.members.fetch();
    } catch (err) {
      unchecked.push(guild.id);
      log.alert('could not read the member list, so bots that joined while offline are unchecked here', {
        guildId: guild.id, err: err.message,
      });
      await record({
        guildId: guild.id,
        action: 'missed_join_check_failed',
        severity: 'high',
        title: 'Could not check for bots added while BotApprove was offline',
        description: `BotApprove was not watching from <t:${Math.floor(last / 1000)}:f> until it came back, `
          + 'and could not read the member list to see whether a bot was added in that time. Check '
          + 'the member list for bots you do not recognise.',
        detail: { reason, error: err.message },
      }).catch(() => {});
      continue;
    }
    checked += 1;

    for (const member of missedBots(guild, since, client.user.id)) {
      gated += 1;
      await record({
        guildId: guild.id,
        botId: member.id,
        action: 'missed_join',
        severity: 'high',
        title: 'Bot added while BotApprove was offline',
        description: `${member.user.tag} joined <t:${Math.floor(member.joinedTimestamp / 1000)}:R>, while `
          + 'BotApprove was not watching. It is going through the approval gate now, as if it had '
          + 'just joined.',
        detail: { bot_tag: member.user.tag, joined_at: member.joinedTimestamp, offline_since: last, reason },
      }).catch(() => {});
      await gate(member).catch((err) =>
        log.error('gate failed for a missed join', { guildId: guild.id, botId: member.id, err: err.message }));
    }
  }

  log.info('missed join sweep done', {
    reason, offlineSince: new Date(last).toISOString(), checked, gated, unchecked: unchecked.length,
  });
  watching = true;
  heartbeat(now);
  return { checked, gated, unchecked };
}

/**
 * Keeps the record of when BotApprove was last watching. A resumed session gets
 * the missed events replayed by Discord, so it needs nothing. A new session
 * does not, so it is swept like a restart.
 */
export function watchSessions(client) {
  const stop = () => { watching = false; };
  client.on(Events.ShardDisconnect, stop);
  client.on(Events.ShardReconnecting, stop);
  client.on(Events.Invalidated, stop);
  client.on(Events.ShardResume, () => { watching = true; heartbeat(); });
  client.on(Events.ShardReady, () => {
    sweepMissed(client, { reason: 'new_session' }).catch((err) =>
      log.error('missed join sweep failed after a new session', { err: err.message }));
  });
  return setInterval(() => {
    if (client.ws?.status === Status.Ready) heartbeat();
  }, BEAT_MS).unref?.();
}

// For tests.
export function resetForTest() { watching = false; }
