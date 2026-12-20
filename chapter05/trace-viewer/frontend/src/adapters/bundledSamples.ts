import type { TraceSession } from '@/types/trace';
import contractDemo from '../../../sample-traces/01-contract-demo.json';
import mockFixSession from '../../../sample-traces/02-mock-run-fix-session.json';
import mockUnderstandLogin from '../../../sample-traces/03-mock-run-understand-login.json';
import multiTurnDemo from '../../../sample-traces/04-multi-turn-demo.json';

// 显式静态 import 确保 vite build 生产包 100% 内联打包内置示例（避免 import.meta.glob 跨 root 失效）
// 保持精选展示顺序：默认首屏直接选中计时完整的契约样本（01），避免落到 0ms 的 Mock 模拟样本上
const RAW_BUNDLED: TraceSession[] = [
  contractDemo as unknown as TraceSession,
  multiTurnDemo as unknown as TraceSession,
  mockFixSession as unknown as TraceSession,
  mockUnderstandLogin as unknown as TraceSession,
];

export function loadBundledSampleSessions(): TraceSession[] {
  return RAW_BUNDLED.filter((item) => item && typeof item.id === 'string' && Array.isArray(item.events)).map(
    (item) => ({
      ...item,
      id: item.id.startsWith('sample:') ? item.id : `sample:${item.id.replace(/^(live|import):/, '')}`,
      source: 'sample' as const,
    }),
  );
}
