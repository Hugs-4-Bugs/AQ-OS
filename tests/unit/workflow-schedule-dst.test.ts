// ═══════════════════════════════════════════════════════════════════
// Unit Tests: Workflow schedule DST behavior (§17)
//
// Pins the verified behavior of the timezone-aware scheduler across
// daylight-saving transitions (default Asia/Kolkata has no DST; other
// workspaces may configure DST-observing timezones).
// ═══════════════════════════════════════════════════════════════════

import { describe, expect, it } from 'vitest';

import {
  DEFAULT_SCHEDULE_TIMEZONE,
  SCHEDULE_CATCHUP_MINUTES,
  getZonedTimeParts,
  shouldFireSchedule,
} from '@/lib/workflow-triggers';

describe('DST-aware scheduling (America/New_York)', () => {
  const config = {
    frequency: 'daily',
    time: '08:00',
    timezone: 'America/New_York',
  };

  it('fires at 08:00 LOCAL TIME before the spring-forward transition (EST = UTC-5)', () => {
    // 2026-03-07 (Saturday) is still EST: 08:00 EST == 13:00 UTC
    expect(shouldFireSchedule(config, new Date('2026-03-07T13:00:00Z'))).toBe(true);
  });

  it('fires at 08:00 LOCAL TIME after the spring-forward transition (EDT = UTC-4)', () => {
    // DST starts Sunday 2026-03-08. On 2026-03-09, 08:00 EDT == 12:00 UTC
    expect(shouldFireSchedule(config, new Date('2026-03-09T12:00:00Z'))).toBe(true);
    // …and the pre-transition UTC instant (13:00 UTC) is now 09:00 local —
    // outside the 15-minute catch-up window, so no double-fire risk.
    expect(shouldFireSchedule(config, new Date('2026-03-09T13:00:00Z'))).toBe(false);
  });

  it('fires at 08:00 LOCAL TIME before and after the fall-back transition', () => {
    // DST ends Sunday 2026-11-01.
    // 2026-10-31 (EDT): 08:00 EDT == 12:00 UTC
    expect(shouldFireSchedule(config, new Date('2026-10-31T12:00:00Z'))).toBe(true);
    // 2026-11-02 (EST): 08:00 EST == 13:00 UTC
    expect(shouldFireSchedule(config, new Date('2026-11-02T13:00:00Z'))).toBe(true);
  });

  it('documents the skipped hour on the spring-forward day (gap behavior)', () => {
    // 2026-03-08 06:30 UTC == 01:30 EST (before the jump)
    expect(getZonedTimeParts(new Date('2026-03-08T06:30:00Z'), 'America/New_York').hour).toBe(1);
    // 2026-03-08 07:30 UTC == 03:30 EDT (after the jump) — 02:xx never exists
    expect(getZonedTimeParts(new Date('2026-03-08T07:30:00Z'), 'America/New_York').hour).toBe(3);
  });

  it('KNOWN LIMITATION (pinned): a schedule inside the skipped hour misses that day', () => {
    // 02:30 America/New_York does not exist on 2026-03-08. At 03:30 local
    // (the first available wall-clock minute) the schedule is already 60
    // minutes "late" — beyond the 15-minute catch-up window — so it does
    // not fire on the transition day. It resumes firing normally the next
    // day. The per-local-day idempotency key guarantees the missed day is
    // never double-fired on 2026-03-09.
    const gapConfig = {
      frequency: 'daily',
      time: '02:30',
      timezone: 'America/New_York',
    };
    expect(shouldFireSchedule(gapConfig, new Date('2026-03-08T07:30:00Z'))).toBe(false); // 03:30 EDT
    expect(shouldFireSchedule(gapConfig, new Date('2026-03-09T06:30:00Z'))).toBe(true); // 02:30 EDT next day
  });
});

describe('default timezone (Asia/Kolkata) is DST-stable', () => {
  it('has no daylight-saving transitions — identical UTC offset in January and July', () => {
    expect(DEFAULT_SCHEDULE_TIMEZONE).toBe('Asia/Kolkata');

    const jan = getZonedTimeParts(new Date('2026-01-15T02:30:00Z'), 'Asia/Kolkata');
    const jul = getZonedTimeParts(new Date('2026-07-15T02:30:00Z'), 'Asia/Kolkata');
    expect(jan.hour).toBe(jul.hour); // both 08:00 IST (UTC+5:30)
    expect(jan.minute).toBe(jul.minute);
    expect(jan.minutesOfDay).toBe(jul.minutesOfDay);
  });

  it('fires the default 08:00 IST schedule year-round at the same UTC instant', () => {
    const config = { frequency: 'daily', time: '08:00' };
    expect(shouldFireSchedule(config, new Date('2026-01-15T02:30:00Z'))).toBe(true);
    expect(shouldFireSchedule(config, new Date('2026-07-15T02:30:00Z'))).toBe(true);
  });
});

describe('per-local-day idempotency across ticks and midnights (restart safety)', () => {
  it('produces the SAME local date key for two ticks inside one catch-up window', () => {
    // Two overlapping scheduler ticks (e.g. restart during the window):
    // 08:05 IST and 08:14 IST on the same Kolkata day → same dateKey →
    // same scheduled_<workflow>_<dateKey> idempotency key → no double fire.
    const tick1 = getZonedTimeParts(new Date('2026-10-04T02:35:00Z'), 'Asia/Kolkata');
    const tick2 = getZonedTimeParts(new Date('2026-10-04T02:44:00Z'), 'Asia/Kolkata');
    expect(tick1.dateKey).toBe('2026-10-04');
    expect(tick1.dateKey).toBe(tick2.dateKey);
    expect(SCHEDULE_CATCHUP_MINUTES).toBe(15); // both ticks sit inside the window
  });

  it('produces a DIFFERENT local date key across the local-midnight boundary', () => {
    // 23:50 IST on Oct 4 vs 00:05 IST on Oct 5 (15 minutes later UTC):
    // different Kolkata calendar days → different idempotency keys → a
    // near-midnight schedule can fire once per local day, never twice for
    // the same day and never lost to the boundary.
    const beforeMidnight = getZonedTimeParts(new Date('2026-10-04T18:20:00Z'), 'Asia/Kolkata');
    const afterMidnight = getZonedTimeParts(new Date('2026-10-04T18:35:00Z'), 'Asia/Kolkata');
    expect(beforeMidnight.dateKey).toBe('2026-10-04');
    expect(afterMidnight.dateKey).toBe('2026-10-05');
    expect(beforeMidnight.dateKey).not.toBe(afterMidnight.dateKey);
  });

  it('a daily schedule fires exactly once per local day: window start and end both match, next day re-arms', () => {
    const config = { frequency: 'daily', time: '23:45', timezone: 'Asia/Kolkata' };
    // 23:45 IST == 18:15 UTC
    expect(shouldFireSchedule(config, new Date('2026-10-04T18:15:00Z'))).toBe(true);
    // inside the window (23:59 IST)
    expect(shouldFireSchedule(config, new Date('2026-10-04T18:29:00Z'))).toBe(true);
    // past the window, same local day (00:20 IST on Oct 5 → 60 min past target)
    expect(shouldFireSchedule(config, new Date('2026-10-04T18:50:00Z'))).toBe(false);
    // the NEXT local day's window re-arms (23:45 IST on Oct 5)
    expect(shouldFireSchedule(config, new Date('2026-10-05T18:15:00Z'))).toBe(true);
  });
});
