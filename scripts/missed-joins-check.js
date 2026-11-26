#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';

if (!process.env.DATABASE_PATH) {
  console.error('Refusing to run against the default database. Set DATABASE_PATH.');
  process.exit(1);
}
const { config } = await import('../src/config.js');
for (const suffix of ['', '-wal', '-shm']) fs.rmSync(config.db.path + suffix, { force: true });
fs.mkdirSync(path.dirname(config.db.path), { recursive: true });

const { instanceState, whitelist } = await import('../src/db/queries.js');
const missed = await import('../src/services/missedJoins.js');
const { db } = await import('../src/db/index.js');

let failures = 0;
const check = (label, actual, expected) => {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (!ok) failures += 1;
  console.log(`${ok ? '  ok  ' : ' FAIL '} ${label}`
    + (ok ? '' : `\n         expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`));
};

const MIN = 60_000;
const NOW = Date.now();
const T = NOW - 30 * MIN;
const SELF = '1545551180640288828';
const A = '100000000000000001';
const B = '100000000000000002';
const C = '100000000000000003';

const member = (id, joined, { bot = true } = {}) => ({ id, user: { bot, tag: `${id}#0001` }, joinedTimestamp: joined });
const guild = (id, arrived, members, { fetchFails = false } = {}) => ({
  id,
  members: {
    me: { joinedTimestamp: arrived },
    cache: new Map(members.map((m) => [m.id, m])),
    fetch: async () => { if (fetchFails) throw new Error('missing access'); },
  },
});

const gated = [];
const gate = async (m) => { gated.push(m.id); };

console.log('\n- the first start, with no record of when it last watched -');
const quiet = guild(A, T - 100 * 24 * 60 * MIN, [member('200000000000000001', T + 5 * MIN)]);
const first = await missed.sweepMissed({ user: { id: SELF }, guilds: { cache: new Map([[A, quiet]]) } },
  { reason: 'startup', now: NOW, gate });
check('nothing is swept', [first.skipped, gated], ['no_record', []]);
check('and it starts keeping the record from now', missed.lastWatched(), NOW);

console.log('\n- after an outage -');
instanceState.set(missed.KEY, String(T));
missed.resetForTest();
whitelist.add(A, '200000000000000005', '300000000000000001');
const a = guild(A, T - 100 * 24 * 60 * MIN, [
  member('200000000000000001', T - 200 * 24 * 60 * MIN),
  member('200000000000000002', T - 10 * MIN),
  member('200000000000000003', T - 1 * MIN),
  member('200000000000000004', T + 5 * MIN),
  member('200000000000000005', T + 5 * MIN),
  member('200000000000000006', T + 5 * MIN, { bot: false }),
  member(SELF, T + 6 * MIN),
]);
// BotApprove itself was re-added to this one while it was down.
const b = guild(B, T + 10 * MIN, [
  member('200000000000000011', T + 2 * MIN),
  member('200000000000000012', T + 12 * MIN),
]);
const c = guild(C, T - 50 * MIN, [member('200000000000000021', T + 3 * MIN)], { fetchFails: true });
const client = { user: { id: SELF }, guilds: { cache: new Map([[A, a], [B, b], [C, c]]) } };
const sweep = await missed.sweepMissed(client, { reason: 'startup', now: NOW, gate });
check('a bot that joined while it was down goes through the gate', gated.includes('200000000000000004'), true);
check('so does one in the last moments before, inside the margin', gated.includes('200000000000000003'), true);
check('and one that joined after it was re-added somewhere', gated.includes('200000000000000012'), true);
check('nothing else does', gated.slice().sort(), ['200000000000000003', '200000000000000004', '200000000000000012']);
check('bots from before it was added are left alone', gated.includes('200000000000000001'), false);
check('as are bots handled live long before the outage', gated.includes('200000000000000002'), false);
check('an approved bot is not put back through the gate', gated.includes('200000000000000005'), false);
check('a person is not a bot', gated.includes('200000000000000006'), false);
check('it does not gate itself', gated.includes(SELF), false);
check('a bot already there when it was re-added is not counted', gated.includes('200000000000000011'), false);
check('a server it could not read is reported, not skipped quietly',
  [sweep.unchecked, db.prepare("SELECT count(*) n FROM security_log WHERE guild_id = ? AND action = 'missed_join_check_failed'").get(C).n],
  [[C], 1]);
check('each one is logged as a missed join first',
  db.prepare("SELECT count(*) n FROM security_log WHERE action = 'missed_join'").get().n, 3);
check('and the record moves on to now', missed.lastWatched(), NOW);

console.log('\n- while the connection is down, the record stays put -');
missed.resetForTest();
missed.heartbeat(NOW + 10 * MIN);
check('a beat does not move it', missed.lastWatched(), NOW);

console.log(failures ? `\n${failures} check(s) failed` : '\nall checks passed');
process.exitCode = failures ? 1 : 0;
