import { describe, expect, it } from 'vitest';
import {
  formatDuration,
  formatDurationShort,
  formatOffset,
  formatThroughput,
  formatTimestampMs,
  formatTokens,
  splitHighlightSegments,
} from '@/utils/format';
import { buildSwimlaneLayouts, buildTimeTicks } from '@/utils/timeline';
import type { TraceEvent } from '@/types/trace';

function makeEvent(partial: Partial<TraceEvent>): TraceEvent {
  return {
    id: 'e1',
    seq: 1,
    turnIndex: 1,
    stepIndex: 1,
    lane: 'tool',
    actor: 'tool',
    name: 'repo.read_file',
    status: 'completed',
    startTimeMs: 1000,
    endTimeMs: 1100,
    durationMs: 100,
    summary: 'read a.ts',
    raw: {},
    ...partial,
  };
}

describe('format utils', () => {
  it('formats durations, timestamps, offsets, tokens, and missing values as —', () => {
    expect(formatDuration(undefined)).toBe('—');
    expect(formatDuration(450)).toBe('450 ms');
    expect(formatDuration(3400)).toBe('3.40 秒');
    expect(formatDuration(75_000)).toBe('1 分 15.0 秒');
    expect(formatDurationShort(15)).toBe('15ms');
    expect(formatDurationShort(2345)).toBe('2.35s');
    expect(formatTimestampMs(null)).toBe('进行中');
    expect(formatTimestampMs(Date.UTC(2026, 9, 7, 0, 5, 27, 707))).toContain('.707');
    expect(formatOffset(1250, 1000)).toBe('+250ms');
    expect(formatOffset(3500, 1000)).toBe('+2.50s');
    expect(formatTokens(455)).toBe('455 tok');
    expect(formatTokens(undefined)).toBe('—');
    expect(formatThroughput(241.9)).toBe('241.9 tok/s');
    expect(formatThroughput(undefined)).toBe('—');
  });

  it('splits highlight segments safely without HTML injection', () => {
    const segs = splitHighlightSegments('read <script>file.ts</script>', 'file');
    expect(segs).toEqual([
      { text: 'read <script>', matched: false },
      { text: 'file', matched: true },
      { text: '.ts</script>', matched: false },
    ]);
  });
});

describe('timeline layout (M06)', () => {
  it('keeps short events accurate with pin marker and separates overlapping events into subRows', () => {
    const events: TraceEvent[] = [
      makeEvent({ id: 't1', seq: 1, startTimeMs: 0, durationMs: 10, lane: 'tool' }),
      makeEvent({ id: 't2', seq: 2, startTimeMs: 1000, durationMs: 5000, lane: 'tool' }),
      makeEvent({ id: 't3', seq: 3, startTimeMs: 2000, durationMs: 4000, lane: 'tool' }),
    ];
    const layouts = buildSwimlaneLayouts(events, 0, 100_000);
    const toolLane = layouts.find((l) => l.lane === 'tool')!;
    expect(toolLane.blocks[0].isPin).toBe(true);
    expect(toolLane.blocks[0].widthPct).toBeCloseTo(0.01, 4);
    expect(toolLane.rowCount).toBe(2);
    expect(toolLane.blocks[1].subRow).toBe(0);
    expect(toolLane.blocks[2].subRow).toBe(1);

    const ticks = buildTimeTicks(10_000, 4);
    expect(ticks).toHaveLength(5);
    expect(ticks[0].label).toBe('0ms');
    expect(ticks[4].label).toBe('10.0s');
  });
});
