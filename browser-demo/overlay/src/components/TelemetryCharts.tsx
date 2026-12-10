import { type ReactNode, useMemo } from 'react';
import { AreaChartBox, Legend, LineChartBox } from '../../../common/charts';
import { ArrowDownUp, Timer } from 'lucide-react';
import type { TelemetryFrame } from '../types/telemetry';
import { fmtClock } from '../lib/format';

interface Props {
  history: TelemetryFrame[];
}

interface Point {
  t: string;
  gateway: number | null;
  wan: number | null;
  dns: number | null;
  download: number;
  upload: number;
}

const COLORS = {
  gateway: '#22d3ee', // cyan-400
  wan: '#a78bfa', // violet-400
  dns: '#fbbf24', // amber-400
  download: '#34d399', // emerald-400
  upload: '#38bdf8', // sky-400
  grid: '#1e293b',
  axis: '#64748b',
};

function ChartCard({ title, icon, children }: { title: string; icon: ReactNode; children: ReactNode }) {
  return (
    <div className="panel p-4">
      <h3 className="panel-title mb-3">
        {icon}
        {title}
      </h3>
      <div>{children}</div>
    </div>
  );
}

export default function TelemetryCharts({ history }: Props) {
  const data = useMemo<Point[]>(
    () =>
      history.map((f) => ({
        t: fmtClock(f.timestamp * 1000),
        // Lost probes render as gaps, which is exactly how packet loss should look.
        gateway: f.hops.gateway.current_ms,
        wan: f.hops.wan.current_ms,
        dns: f.hops.dns.current_ms,
        download: Number(f.bandwidth.download_mbps.toFixed(3)),
        upload: Number(f.bandwidth.upload_mbps.toFixed(3)),
      })),
    [history],
  );


  return (
    <div className="grid gap-4 xl:grid-cols-2">
      <ChartCard title="Latency · Gateway vs WAN vs DNS (ms)" icon={<Timer className="h-3.5 w-3.5" />}>
        <LineChartBox
          data={data}
          xKey="t"
          height={232}
          refLines={[{ y: 150, color: '#f59e0b' }]}
          tipFmt={(v) => `${v.toFixed(v >= 100 ? 0 : 1)} ms`}
          series={[{ key: 'gateway', color: COLORS.gateway, label: 'Gateway' }, { key: 'wan', color: COLORS.wan, label: 'WAN' }, { key: 'dns', color: COLORS.dns, label: 'DNS' }]}
        />
        <Legend series={[{ key: 'gateway', color: COLORS.gateway, label: 'Gateway' }, { key: 'wan', color: COLORS.wan, label: 'WAN' }, { key: 'dns', color: COLORS.dns, label: 'DNS' }]} />
      </ChartCard>

      <ChartCard title="Throughput · Download vs Upload (Mbps)" icon={<ArrowDownUp className="h-3.5 w-3.5" />}>
        <AreaChartBox
          data={data as unknown as Record<string, number | string>[]}
          xKey="t"
          height={232}
          stacked={false}
          gradientOpacity={0.35}
          xTickEvery={Math.max(1, Math.ceil(data.length / 6))}
          yFmt={(v) => (v >= 10 || Number.isInteger(v) ? v.toFixed(0) : v.toFixed(1))}
          series={[{ key: 'download', color: COLORS.download, label: 'Download' }, { key: 'upload', color: COLORS.upload, label: 'Upload' }]}
        />
        <Legend series={[{ key: 'download', color: COLORS.download, label: 'Download' }, { key: 'upload', color: COLORS.upload, label: 'Upload' }]} />
      </ChartCard>
    </div>
  );
}
