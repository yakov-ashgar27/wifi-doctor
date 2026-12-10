import Header from './components/Header';
import VerdictBanner from './components/VerdictBanner';
import TopologyMap from './components/TopologyMap';
import TelemetryCharts from './components/TelemetryCharts';
import ChaosControls from './components/ChaosControls';
import IncidentTable from './components/IncidentTable';
import StressTestPanel from './components/StressTestPanel';
import { useTelemetry } from './hooks/useTelemetry';

export default function App() {
  const t = useTelemetry();

  return (
    <div className="min-h-screen">
      <Header connection={t.connection} reconnectAttempt={t.reconnectAttempt} latest={t.latest} onReconnect={t.reconnectNow} />
      <main className="mx-auto flex max-w-[1500px] flex-col gap-4 px-4 py-5 sm:px-6">
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-cyan-500/30 bg-cyan-500/[0.07] px-4 py-2.5 text-xs text-cyan-50">
          <span>
            <b className="font-semibold">Live browser demo.</b> A browser cannot ping your router, so the probes come from a simulated home Wi-Fi network. The analysis is the real RCA engine, ported to TypeScript. Try the <b className="font-semibold">Chaos Simulation</b> buttons and the bufferbloat test.
          </span>
          <span className="flex gap-3">
            <a className="text-cyan-300 hover:underline" href="https://github.com/yakov-ashgar27/wifi-doctor">Source code</a>
            <a className="text-cyan-300 hover:underline" href="https://yakov-ashgar27.github.io/#projects">← Portfolio</a>
          </span>
        </div>
        <VerdictBanner frame={t.latest} />
        <div className="grid items-start gap-4 xl:grid-cols-[minmax(0,1fr)_360px]">
          <ChaosControls mode={t.chaosMode} disabled={t.connection !== 'open' || t.stressTest?.state === 'running'} />
          <StressTestPanel status={t.stressTest} chaosMode={t.chaosMode} connected={t.connection === 'open'} />
        </div>
        <TopologyMap frame={t.latest} />
        <TelemetryCharts history={t.history} />
        <IncidentTable refreshKey={t.incidentVersion} />
        <footer className="pb-4 pt-2 text-center text-[11px] text-slate-600">
          WiFi-Doctor · probes every 1.5 s · 100% local, no data leaves this machine
        </footer>
      </main>
    </div>
  );
}
