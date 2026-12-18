import type { TraceEvent, TraceLane } from '@/types/trace';

export interface TimelineBlock {
  event: TraceEvent;
  leftPct: number;
  widthPct: number;
  isPin: boolean;
  subRow: number;
}

export interface LaneLayout {
  lane: TraceLane;
  label: string;
  blocks: TimelineBlock[];
  rowCount: number;
}

/**
 * 精确三泳道时间轴坐标与重叠分层算法（解决 M06）：
 * - 严格按真实时间比例绘制，不把短事件强行拉伸为大宽度扭曲耗时；
 * - 视觉宽度低于 0.25%（约 2px）的事件标记 isPin=true，用 2px 标线 + 独立扩展热区渲染；
 * - 同泳道时间重叠的事件自动分配 subRow 避免互相遮挡。
 */
export function buildSwimlaneLayouts(
  events: TraceEvent[],
  sessionStartMs: number,
  totalDurationMs: number,
): LaneLayout[] {
  const safeTotal = Math.max(totalDurationMs, 1);
  const laneMeta: Array<{ lane: TraceLane; label: string }> = [
    { lane: 'input', label: '输入' },
    { lane: 'model', label: '模型' },
    { lane: 'tool', label: '工具' },
  ];

  return laneMeta.map(({ lane, label }) => {
    const laneEvents = events
      .filter((e) => e.lane === lane)
      .sort((a, b) => a.startTimeMs - b.startTimeMs || a.seq - b.seq);

    const rowEndPcts: number[] = [];
    const blocks: TimelineBlock[] = [];

    for (const event of laneEvents) {
      const rawLeft = ((event.startTimeMs - sessionStartMs) / safeTotal) * 100;
      const leftPct = Math.min(Math.max(rawLeft, 0), 100);
      const rawWidth = (Math.max(event.durationMs, 0) / safeTotal) * 100;
      const widthPct = Math.min(Math.max(rawWidth, 0), Math.max(0, 100 - leftPct));
      const isPin = widthPct < 0.28;
      const effectiveRight = leftPct + Math.max(widthPct, 0.35);

      let subRow = 0;
      while (subRow < rowEndPcts.length && rowEndPcts[subRow] > leftPct + 0.05) {
        subRow += 1;
      }
      rowEndPcts[subRow] = effectiveRight;

      blocks.push({ event, leftPct, widthPct, isPin, subRow });
    }

    return {
      lane,
      label,
      blocks,
      rowCount: Math.max(1, rowEndPcts.length),
    };
  });
}

export function buildTimeTicks(totalDurationMs: number, tickCount = 5): Array<{ pct: number; label: string }> {
  const safeTotal = Math.max(totalDurationMs, 1);
  const ticks: Array<{ pct: number; label: string }> = [];
  for (let i = 0; i <= tickCount; i += 1) {
    const ratio = i / tickCount;
    const ms = safeTotal * ratio;
    const label = ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`;
    ticks.push({ pct: ratio * 100, label });
  }
  return ticks;
}
