import { demoService } from '../demo/engine';
import type { ChaosMode, ChaosState, IncidentPage, StressTestStatus } from '../types/telemetry';

// Browser demo: the same calls, answered by the service running in this tab.
const later = <T,>(fn: () => T) => new Promise<T>((resolve, reject) => setTimeout(() => { try { resolve(fn()); } catch (e) { reject(e); } }, 80));

export const api = {
  incidents: (page: number, pageSize: number, realOnly: boolean) =>
    later<IncidentPage>(() => demoService().incidents(page, pageSize, realOnly)),
  setChaos: (mode: ChaosMode) => later<ChaosState>(() => demoService().setChaos(mode)),
  startStressTest: () => later<StressTestStatus>(() => demoService().startStressTest()),
  stressTestStatus: () => later<StressTestStatus>(() => demoService().startStressTest()),
  exportUrl: (realOnly: boolean) => `data:text/csv;charset=utf-8,${encodeURIComponent(demoService().csv(realOnly))}`,
};
