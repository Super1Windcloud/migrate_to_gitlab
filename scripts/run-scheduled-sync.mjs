import { pathToFileURL } from 'node:url';

export const syncTimeZone = 'America/Los_Angeles';
const pacificHour = new Intl.DateTimeFormat('en-US', {
  timeZone: syncTimeZone,
  hour: 'numeric',
  hourCycle: 'h23',
});

// Oxmgr evaluates cron in UTC. One of the 03:00 and 04:00 UTC ticks is 20:00 Pacific.
export function isSyncHour(now) {
  return pacificHour.format(now) === '20';
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const now = new Date();
  if (isSyncHour(now)) await import('../src/upstream-sync.mjs');
  else console.log(JSON.stringify({ at: now.toISOString(), action: 'skipped off-hour UTC tick', timezone: syncTimeZone }));
}
