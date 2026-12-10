/**
 * WiFi-Doctor, browser edition.
 *
 * A browser tab cannot send ICMP or read the Wi-Fi radio, so the probes come from a
 * simulated home network (a 5 GHz Wi-Fi link to a router, Cloudflare WAN, router DNS).
 * Everything downstream is the backend ported to TypeScript: engine/simulator.py
 * (chaos fault injection), engine/analyzer.py (rolling windows, MAD baselines, the RCA
 * decision tree and its wording), engine/recorder.py (incident lifecycle) and
 * engine/stress_test.py (bufferbloat grading). The WebSocket becomes subscribe().
 */
import type {
  BandwidthStats, ChaosMode, ChaosState, Diagnosis, HopId, HopStats, Incident, IncidentPage, NetworkInfo,
  ServerMessage, StressTestResult, StressTestStatus, TelemetryFrame, WifiInfo,
} from '../types/telemetry';

// ---------------------------------------------------------------- config.py
const S = {
  probe_interval_s: 1.5, window_size: 60, recent_rtt_samples: 8, recent_loss_samples: 20, min_samples_for_verdict: 4,
  min_lost_probes: 2, history_frames: 80,
  gateway_healthy_ms: 15, gateway_warn_ms: 35, gateway_bloat_ms: 40, gateway_crit_ms: 100,
  wan_bloat_ms: 100, wan_warn_ms: 120, wan_crit_ms: 300, dns_warn_ms: 150, dns_crit_ms: 500,
  loss_warn_pct: 3, loss_crit_pct: 10, local_bw_limit_mbps: 15, bloat_utilization_pct: 70,
  incident_cooldown_s: 30, incident_recovery_ticks: 3,
  baseline_window_size: 400, baseline_min_samples: 60, zscore_threshold: 3.5, baseline_sigma_floor_ms: 1,
  anomaly_floor: { gateway: 15, wan: 35, dns: 45 } as Record<HopId, number>,
  baseline_anomaly_admit_every: 10, wifi_weak_rssi_dbm: -72, stress_duration_s: 8, warmup_s: 1,
};

// ---------------------------------------------------------------- random
let seed = 20261210;
function rand() {
  let t = (seed = (seed + 0x6d2b79f5) >>> 0);
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}
const U = (a: number, b: number) => a + (b - a) * rand();
const gauss = () => { let u = 0; while (!u) u = rand(); return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rand()); };
const r2 = (v: number | null | undefined, nd = 2) => (v == null || !Number.isFinite(v) ? null : Math.round(v * 10 ** nd) / 10 ** nd);
const median = (xs: number[]) => { const s = [...xs].sort((a, b) => a - b), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const pct = (xs: number[], q: number) => { const s = [...xs].sort((a, b) => a - b), i = (q / 100) * (s.length - 1), lo = Math.floor(i); return s[lo] + (s[Math.ceil(i)] - s[lo]) * (i - lo); };
const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;

// ---------------------------------------------------------------- the simulated home network
const HOPS: HopId[] = ['gateway', 'wan', 'dns'];
const NETWORK: NetworkInfo = {
  hostname: 'demo-laptop', platform: 'Browser demo (simulated network)', interface: 'wlan0',
  local_ip: '192.168.1.23', gateway_ip: '192.168.1.1', dns_server: '192.168.1.1', probe_backend: 'icmp_dgram',
};
interface Probe { target: string | null; method: string; rtt_ms: number | null; simulated: boolean }
interface Bw { download_mbps: number; upload_mbps: number; peak_download_mbps: number; peak_upload_mbps: number; top_process: BandwidthStats['top_process']; simulated: boolean }

class HomeNetwork {
  private spike = 0;
  private bgDown = 3;
  private bgUp = 0.4;
  private top = { name: 'chrome', pid: 4312, connections: 23, io_mbps: 2.1 };
  /** extra queueing delay while the bufferbloat test loads the link */
  loadDelay = 0;
  loadMbps: [number, number] = [0, 0];
  probe(): Record<HopId, Probe> {
    if (this.spike > 0) this.spike -= 1;
    else if (rand() < 0.004) this.spike = 2 + Math.floor(rand() * 2); // the odd microwave / neighbour burst
    const air = Math.max(0.6, 2.6 + 0.7 * gauss() + (rand() < 0.06 ? U(2, 6) : 0) + (this.spike ? U(6, 14) : 0));
    const lost = (p: number) => rand() < p;
    const q = this.loadDelay ? this.loadDelay * U(0.7, 1.25) : 0;
    const gw = lost(0.002) ? null : air + q * 0.8;
    const wan = lost(0.003) ? null : air + 6.2 + Math.abs(1.1 * gauss()) + q;
    const dns = lost(0.002) ? null : air + 8.1 + Math.abs(1.6 * gauss()) + (rand() < 0.03 ? U(10, 30) : 0) + q * 0.7;
    return {
      gateway: { target: NETWORK.gateway_ip, method: 'icmp', rtt_ms: gw == null ? null : r2(gw, 2), simulated: false },
      wan: { target: '1.1.1.1', method: 'icmp', rtt_ms: wan == null ? null : r2(wan, 2), simulated: false },
      dns: { target: NETWORK.dns_server, method: 'udp/53', rtt_ms: dns == null ? null : r2(dns, 2), simulated: false },
    };
  }
  bandwidth(): Bw {
    this.bgDown = Math.min(18, Math.max(0.2, this.bgDown + U(-0.8, 0.8) + (rand() < 0.03 ? U(3, 9) : 0) - (this.bgDown > 8 ? 1.5 : 0)));
    this.bgUp = Math.min(3, Math.max(0.05, this.bgUp + U(-0.15, 0.15)));
    if (rand() < 0.02) this.top = rand() < 0.5 ? { name: 'chrome', pid: 4312, connections: 23, io_mbps: 0 } : rand() < 0.5 ? { name: 'Spotify', pid: 2290, connections: 4, io_mbps: 0 } : { name: 'Teams', pid: 6120, connections: 11, io_mbps: 0 };
    const down = this.bgDown + this.loadMbps[0], up = this.bgUp + this.loadMbps[1];
    return {
      download_mbps: down, upload_mbps: up, peak_download_mbps: Math.max(94.6, down), peak_upload_mbps: Math.max(19.4, up),
      top_process: { ...this.top, io_mbps: r2(down * 0.7, 1) }, simulated: false,
    };
  }
  wifi(): WifiInfo {
    return {
      is_wireless: true, interface: 'wlan0', ssid: 'HomeNet-5G', rssi_dbm: -57 + Math.round(gauss() * 1.5), signal_pct: null, rssi_estimated: false,
      band: '5 GHz', channel: 40, frequency_mhz: 5200, radio_type: '802.11ac', rx_rate_mbps: 433.3, tx_rate_mbps: 390,
      signal_quality: 'good', source: 'demo', error: null, simulated: false,
    };
  }
}

// ---------------------------------------------------------------- simulator.py
class Chaos {
  mode: ChaosMode = 'none';
  since: number | null = null;
  private ticks = 0;
  set(mode: ChaosMode, now: number) { if (mode !== this.mode) { this.mode = mode; this.since = mode !== 'none' ? now : null; this.ticks = 0; } }
  private add(s: Probe, extra: number, loss: number): Probe {
    if (s.target == null) return s;
    if (rand() < loss || s.rtt_ms == null) return { ...s, rtt_ms: null, simulated: true };
    return { ...s, rtt_ms: r2(s.rtt_ms + Math.max(extra, 0), 2), simulated: true };
  }
  apply(p: Record<HopId, Probe>, bw: Bw): [Record<HopId, Probe>, Bw] {
    if (this.mode === 'none') return [p, bw];
    const k = Math.min(1, (this.ticks + 1) / 3);
    this.ticks += 1;
    let { gateway: gw, wan, dns } = p;
    if (this.mode === 'wifi_lag') {
      const local = U(40, 160) * k;
      gw = this.add(gw, local, 0.08 * k); wan = this.add(wan, local + U(0, 15), 0.08 * k); dns = this.add(dns, local * 0.6, 0.03 * k);
    } else if (this.mode === 'isp_loss') {
      const up = U(110, 260) * k;
      gw = this.add(gw, U(0, 1.5), 0); wan = this.add(wan, up, 0.18 * k); dns = this.add(dns, up * 0.3, 0.02 * k);
    } else if (this.mode === 'dns_slowdown') {
      gw = this.add(gw, 0, 0); wan = this.add(wan, U(0, 4), 0); dns = this.add(dns, U(220, 900) * k, 0.12 * k);
    } else if (this.mode === 'bufferbloat') {
      const queue = U(45, 140) * k;
      gw = this.add(gw, queue, 0.01 * k); wan = this.add(wan, queue + U(30, 90) * k, 0.02 * k); dns = this.add(dns, queue * 0.7, 0.01 * k);
      const sd = U(0.86, 0.98) * k, su = U(0.8, 0.97) * k;
      bw = {
        ...bw, download_mbps: bw.download_mbps + 100 * sd, upload_mbps: bw.upload_mbps + 20 * su,
        peak_download_mbps: Math.max(bw.peak_download_mbps, 100), peak_upload_mbps: Math.max(bw.peak_upload_mbps, 20),
        top_process: { name: 'chaos-bulk-transfer', pid: 0, connections: 16, io_mbps: r2(100 * sd, 1) }, simulated: true,
      };
    }
    return [{ gateway: gw, wan, dns }, bw];
  }
  applyWifi(w: WifiInfo): WifiInfo {
    if (this.mode !== 'wifi_lag') return w;
    return { ...w, ssid: w.ssid ?? 'chaos-lab', rssi_dbm: -79 + Math.floor(U(-2, 3)), signal_pct: null, band: '2.4 GHz', channel: 6, frequency_mhz: 2437, rx_rate_mbps: 26, tx_rate_mbps: 19.5, signal_quality: 'weak', simulated: true };
  }
}

// ---------------------------------------------------------------- analyzer.py
class Baseline {
  samples: number[] = [];
  private held = 0;
  get ready() { return this.samples.length >= S.baseline_min_samples; }
  reset() { this.samples = []; this.held = 0; }
  stats(): [number | null, number | null] {
    if (!this.samples.length) return [null, null];
    const m = median(this.samples);
    const mad = median(this.samples.map((x) => Math.abs(x - m)));
    return [m, Math.max(1.4826 * mad, S.baseline_sigma_floor_ms)];
  }
  z(v: number | null) { const [m, s] = this.stats(); return v == null || m == null || s == null ? null : (v - m) / s; }
  observe(rtt: number | null, anomalous: boolean) {
    if (rtt == null) return;
    if (anomalous) { this.held += 1; if (this.held % S.baseline_anomaly_admit_every) return; }
    this.samples.push(rtt);
    if (this.samples.length > S.baseline_window_size) this.samples.shift();
  }
}

type HS = HopStats & { recent_lost: number };
const LABELS: Record<HopId, string> = { gateway: 'Local Router / Gateway', wan: 'ISP / External WAN', dns: 'DNS Resolver' };
const fmt = (ms: number | null | undefined) => (ms == null || ms === Infinity ? 'no reply' : ms >= 10 ? `${ms.toFixed(0)} ms` : `${ms.toFixed(1)} ms`);
const excess = (v: number | null, t: number) => (v == null || v === Infinity ? 1 : Math.max(0, Math.min(1, v / t - 1)));
const sgn = (z: number) => (z >= 0 ? `+${z.toFixed(1)}` : z.toFixed(1));

class Analyzer {
  windows: Record<HopId, (number | null)[]> = { gateway: [], wan: [], dns: [] };
  baselines: Record<HopId, Baseline> = { gateway: new Baseline(), wan: new Baseline(), dns: new Baseline() };
  tick = 0;
  reset() { for (const h of HOPS) this.windows[h] = []; }

  private compute(data: (number | null)[]) {
    const ok = data.filter((s): s is number => s != null);
    const n = data.length;
    const jitter = ok.length >= 2 ? mean(ok.slice(1).map((v, i) => Math.abs(v - ok[i]))) : null;
    const recentOk = data.slice(-S.recent_rtt_samples * 2).filter((s): s is number => s != null).slice(-S.recent_rtt_samples);
    const rw = data.slice(-S.recent_loss_samples);
    const lostR = rw.filter((s) => s == null).length;
    return {
      current_ms: n ? data[n - 1] : null, avg_ms: ok.length ? mean(ok) : null, p95_ms: ok.length ? pct(ok, 95) : null,
      min_ms: ok.length ? Math.min(...ok) : null, max_ms: ok.length ? Math.max(...ok) : null, jitter_ms: jitter,
      loss_pct: n ? ((n - ok.length) / n) * 100 : 0, recent_ms: recentOk.length ? median(recentOk) : null,
      recent_loss_pct: rw.length ? (lostR / rw.length) * 100 : 0, recent_lost: lostR, samples: n, last_ok: n > 0 && data[n - 1] != null,
    };
  }
  private status(hop: HopId, m: ReturnType<Analyzer['compute']>, anomaly: boolean): HS['status'] {
    if (m.samples === 0) return 'UNKNOWN';
    const [warn, crit] = hop === 'gateway' ? [S.gateway_warn_ms, S.gateway_crit_ms] : hop === 'wan' ? [S.wan_warn_ms, S.wan_crit_ms] : [S.dns_warn_ms, S.dns_crit_ms];
    const lossy = m.recent_lost >= S.min_lost_probes;
    if ((lossy && m.recent_loss_pct >= S.loss_crit_pct) || m.recent_ms == null || m.recent_ms > crit) return 'CRITICAL';
    if ((lossy && m.recent_loss_pct > S.loss_warn_pct) || m.recent_ms > warn || anomaly) return 'WARNING';
    return 'HEALTHY';
  }

  ingest(probes: Record<HopId, Probe>, bw: Bw, chaosMode: ChaosMode, wifi: WifiInfo, ts: number, learn: boolean): TelemetryFrame {
    this.tick += 1;
    const hops = {} as Record<HopId, HS>;
    for (const hop of HOPS) {
      const s = probes[hop];
      const w = this.windows[hop];
      w.push(s.rtt_ms);
      if (w.length > S.window_size) w.shift();
      const m = this.compute(w);
      const b = this.baselines[hop];
      const [bm, bs] = b.stats();
      const z = b.z(m.recent_ms);
      const anomaly = b.ready && z != null && z > S.zscore_threshold && m.recent_ms != null && m.recent_ms > S.anomaly_floor[hop];
      if (learn && !s.simulated) b.observe(s.rtt_ms, anomaly);
      hops[hop] = {
        hop, label: LABELS[hop], target: s.target, method: s.method,
        current_ms: r2(m.current_ms), avg_ms: r2(m.avg_ms), p95_ms: r2(m.p95_ms), min_ms: r2(m.min_ms), max_ms: r2(m.max_ms),
        jitter_ms: r2(m.jitter_ms), loss_pct: Math.round(m.loss_pct * 10) / 10, recent_ms: r2(m.recent_ms),
        recent_loss_pct: Math.round(m.recent_loss_pct * 10) / 10, recent_lost: m.recent_lost, samples: m.samples, last_ok: m.last_ok,
        status: this.status(hop, m, anomaly), simulated: s.simulated, baseline_median_ms: r2(bm), baseline_sigma_ms: r2(bs),
        baseline_samples: b.samples.length, z_score: r2(z), anomaly,
      };
    }
    const util = Math.round(Math.min(Math.max(bw.download_mbps / bw.peak_download_mbps, bw.upload_mbps / bw.peak_upload_mbps), 1) * 1000) / 10;
    const bandwidth: BandwidthStats = {
      download_mbps: r2(bw.download_mbps, 3)!, upload_mbps: r2(bw.upload_mbps, 3)!, peak_download_mbps: r2(bw.peak_download_mbps)!,
      peak_upload_mbps: r2(bw.peak_upload_mbps)!, utilization_pct: util, interface: 'wlan0', link_speed_mbps: 433, is_wireless: true,
      top_process: bw.top_process, simulated: bw.simulated,
    };
    return { tick: this.tick, timestamp: ts, chaos_mode: chaosMode, network: NETWORK, hops, bandwidth, diagnosis: this.diagnose(hops, bw, bandwidth, wifi), wifi };
  }

  private diagnose(hops: Record<HopId, HS>, raw: Bw, bw: BandwidthStats, wifi: WifiInfo): Diagnosis {
    const { gateway: gw, wan, dns } = hops;
    const rtt = (h: HS) => (h.recent_ms != null ? h.recent_ms : Infinity);
    const gwR = rtt(gw), wanR = rtt(wan), dnsR = rtt(dns);
    const eff = (h: HS) => (h.recent_lost >= S.min_lost_probes ? h.recent_loss_pct : 0);
    const gwL = eff(gw), wanL = eff(wan), dnsL = eff(dns);
    const util = bw.utilization_pct, traffic = raw.download_mbps + raw.upload_mbps;
    const top = bw.top_process?.name ?? null;
    const sampleBonus = 5 * Math.min(1, Math.min(gw.samples || wan.samples, wan.samples) / 20);
    const evidence: Diagnosis['evidence'] = {
      gateway_rtt_ms: r2(gw.recent_ms), gateway_loss_pct: gwL, wan_rtt_ms: r2(wan.recent_ms), wan_loss_pct: wanL, wan_jitter_ms: wan.jitter_ms,
      dns_ms: r2(dns.recent_ms), dns_loss_pct: dnsL, download_mbps: r2(raw.download_mbps), upload_mbps: r2(raw.upload_mbps), utilization_pct: util,
      top_process: top, gateway_z: gw.z_score ?? null, wan_z: wan.z_score ?? null, dns_z: dns.z_score ?? null,
      gateway_baseline_ms: gw.baseline_median_ms ?? null, wan_baseline_ms: wan.baseline_median_ms ?? null, dns_baseline_ms: dns.baseline_median_ms ?? null,
      rssi_dbm: wifi.rssi_dbm, wifi_band: wifi.band, wifi_channel: wifi.channel, wifi_ssid: wifi.ssid,
    };
    const verdict = (status: Diagnosis['status'], layer: Diagnosis['root_cause_layer'], conf: number, title: string, explanation: string, recommended_action: string): Diagnosis =>
      ({ status, root_cause_layer: layer, confidence_score: Math.trunc(Math.max(5, Math.min(99, Math.round(conf)))), title, explanation, recommended_action, evidence });

    if (wan.samples < S.min_samples_for_verdict)
      return verdict('HEALTHY', 'NONE', 20, 'Collecting baseline telemetry', `Gathering the first probes across gateway, WAN and DNS (${wan.samples}/${S.min_samples_for_verdict} samples). A verdict will appear in a few seconds.`, 'No action needed.');

    const gwKnown = gw.status !== 'UNKNOWN' && !(gwL >= 100 && wanL < 100);
    if (wanL >= 100 && (!gwKnown || gwL >= 100)) {
      const local = gwKnown ? 'the router does not answer either' : 'no gateway responds';
      return verdict('CRITICAL', 'LOCAL_WIFI', 92 + sampleBonus, 'Network link down', `Every external probe in the last ${S.recent_loss_samples} attempts failed and ${local}. This device has no working path to the Internet.`, "Check that Wi-Fi is connected (or the cable is seated), power-cycle the router/modem, and look at the router's WAN/Internet LED.");
    }
    const gwAnom = gwKnown && !!gw.anomaly, wanAnom = !!wan.anomaly, dnsAnom = !!dns.anomaly;
    const gwStatic = gwKnown && (gwR > S.gateway_warn_ms || gwL > S.loss_warn_pct);
    const wanStatic = wanR > S.wan_warn_ms || wanL > S.loss_warn_pct;
    const dnsStatic = dnsR > S.dns_warn_ms || dnsL > S.loss_warn_pct;
    const gwBad = gwStatic || gwAnom, wanBad = wanStatic || wanAnom, dnsBad = dnsStatic || dnsAnom;
    const gwClean = !gwKnown || (gwR < S.gateway_healthy_ms && gwL === 0 && !gwAnom);
    const wanOk = !wanBad && wanR <= S.wan_bloat_ms;
    const zEx = (h: HS) => (!h.anomaly || h.z_score == null ? 0 : Math.max(0, Math.min(1, (h.z_score - S.zscore_threshold) / S.zscore_threshold)));
    const zBonus = (h: HS) => (h.anomaly ? 4 + 6 * zEx(h) : 0);
    const severity = (pairs: [number, number][], loss = 0): Diagnosis['status'] => (loss >= S.loss_crit_pct || pairs.some(([v, c]) => v > c) ? 'CRITICAL' : 'WARNING');
    const baselineNote = (h: HS) => (!h.anomaly || h.baseline_median_ms == null || h.z_score == null ? '' :
      ` That is abnormal for this network: the learned baseline for this hop is ${fmt(h.baseline_median_ms)} (robust z-score ${sgn(h.z_score)} over ${h.baseline_samples} samples).`);

    // 1. bufferbloat
    const bloat = (gwKnown && gwR > S.gateway_bloat_ms) || wanR > S.wan_bloat_ms || gwAnom || wanAnom;
    if (bloat && util > S.bloat_utilization_pct) {
      const ex = Math.max(gwKnown ? excess(gwR, S.gateway_bloat_ms) : 0, excess(wanR, S.wan_bloat_ms), zEx(gw), zEx(wan));
      const uf = (util - S.bloat_utilization_pct) / (100 - S.bloat_utilization_pct);
      const conf = 58 + 18 * ex + 14 * uf + sampleBonus + (dnsR < S.dns_warn_ms ? 4 : 0) + Math.max(zBonus(gw), zBonus(wan)) / 2;
      const hog = top ? ` The heaviest network user right now is '${top}'.` : '';
      const dir = raw.upload_mbps / raw.peak_upload_mbps > raw.download_mbps / raw.peak_download_mbps ? 'upload' : 'download';
      return verdict(severity([[gwR, S.gateway_crit_ms], [wanR, S.wan_crit_ms]], Math.max(gwL, wanL)), 'BUFFERBLOAT', conf, 'Local bandwidth saturation (bufferbloat)',
        `Your link is running at ${util.toFixed(0)}% of its observed peak (${raw.download_mbps.toFixed(1)} Mbps down / ${raw.upload_mbps.toFixed(1)} Mbps up) and latency has inflated to ${fmt(gwR)} at the gateway and ${fmt(wanR)} to the Internet. Packets are queuing in an oversized router buffer, so interactive traffic (calls, games, browsing) waits behind the bulk ${dir}.${hog}${baselineNote(wan.anomaly ? wan : gw)}`,
        "Pause or rate-limit the bulk transfer, and enable Smart Queue Management (SQM: fq_codel or CAKE) on your router, setting its shaper to ~90% of your plan's speed. QoS for real-time apps also helps.");
    }
    // 2. local Wi-Fi
    if (gwBad) {
      const ex = Math.max(gwStatic ? excess(gwR, S.gateway_warn_ms) : 0, gwL > 0 ? excess(gwL, S.loss_warn_pct) : 0, zEx(gw));
      const [physText, physAction, physBonus] = this.wifiEvidence(wifi);
      const low = traffic < S.local_bw_limit_mbps;
      const conf = 55 + 25 * ex + sampleBonus + (wanR >= gwR ? 8 : 0) + (gw.jitter_ms && gw.jitter_ms > 10 ? 6 : 0) - (low ? 0 : 18) + zBonus(gw) + physBonus;
      const loadNote = low ? `Local traffic is low (${traffic.toFixed(1)} Mbps), so this is not caused by your own downloads.` : `Local traffic is moderate (${traffic.toFixed(1)} Mbps) but not saturating the link, so radio conditions remain the most likely cause.`;
      return verdict(severity([[gwR, S.gateway_crit_ms]], gwL), 'LOCAL_WIFI', conf, 'Wi-Fi signal degradation or router congestion',
        `The very first hop is unhealthy: the gateway (${gw.target}) answers in ${fmt(gwR)} with ${gwL.toFixed(0)}% loss and ${fmt(gw.jitter_ms)} jitter, where a healthy LAN is under ${S.gateway_healthy_ms} ms. Every packet to the Internet must cross this hop first. ${loadNote}${baselineNote(gw)}${physText}`,
        physAction ? `${physAction}Then change to a less congested Wi-Fi channel and reboot the router. If it persists, test with an Ethernet cable to confirm the wireless link is the culprit.`
          : 'Move closer to the router or remove obstructions, switch to the 5 GHz / 6 GHz band, change to a less congested Wi-Fi channel, and reboot the router. If it persists, test with an Ethernet cable to confirm the wireless link is the culprit.');
    }
    // 3. ISP
    if (wanBad) {
      const ex = Math.max(wanStatic ? excess(wanR, S.wan_warn_ms) : 0, wanL > 0 ? excess(wanL, S.loss_warn_pct) : 0, zEx(wan));
      const conf = 58 + 22 * ex + sampleBonus + (gwClean ? 12 : 0) + zBonus(wan);
      const gwNote = gwClean && gwKnown ? `Your local network is clean (gateway ${fmt(gwR)}, 0% loss), so the problem is beyond your router.`
        : !gwKnown ? 'The gateway could not be measured directly, but local traffic is light.' : `The gateway is acceptable (${fmt(gwR)}), and the WAN degradation is far larger.`;
      return verdict(severity([[wanR, S.wan_crit_ms]], wanL), 'ISP_WAN', conf, 'ISP backbone congestion or upstream routing issue',
        `Latency to ${wan.target} is ${fmt(wanR)} with ${wanL.toFixed(0)}% packet loss and ${fmt(wan.jitter_ms)} jitter. ${gwNote}${baselineNote(wan)}`,
        "Power-cycle the modem/ONT, then check your ISP's status page. If degradation persists, export the ISP Evidence Report (CSV) below and open a ticket with your provider — it timestamps the loss and proves your local network was healthy.");
    }
    // 4. DNS
    if (dnsBad && wanOk) {
      const failing = dnsL > S.loss_warn_pct;
      const ex = Math.max(dnsStatic ? excess(dnsR, S.dns_warn_ms) : 0, failing ? excess(dnsL, S.loss_warn_pct) : 0, zEx(dns));
      const conf = 62 + 22 * ex + sampleBonus + (gwClean ? 8 : 0) + zBonus(dns);
      const what = failing ? `${dnsL.toFixed(0)}% of DNS queries are timing out` : `name resolution takes ${fmt(dnsR)}`;
      return verdict(severity([[dnsR, S.dns_crit_ms]], dnsL), 'DNS_SERVER', conf, 'Slow or unresponsive DNS resolver',
        `Connectivity itself is fine (gateway ${fmt(gwR)}, WAN ${fmt(wanR)}), but ${what} against resolver ${dns.target}. Every new website or app connection waits on DNS before it can start, which feels like a slow Internet even though bandwidth is fine.${baselineNote(dns)}`,
        "Switch your DNS to a fast public resolver such as 1.1.1.1 / 1.0.0.1 (Cloudflare) or 8.8.8.8 / 8.8.4.4 (Google), on this device or on the router's DHCP settings so all devices benefit.");
    }
    // 5. healthy
    const margins = [1 - Math.min(wanR / S.wan_warn_ms, 1), 1 - Math.min(dnsR / S.dns_warn_ms, 1)];
    if (gwKnown) margins.push(1 - Math.min(gwR / S.gateway_warn_ms, 1));
    return verdict('HEALTHY', 'NONE', 70 + 24 * Math.min(...margins) + sampleBonus, 'All network layers healthy',
      `Gateway ${gwKnown ? fmt(gwR) : 'n/a'}, Internet ${fmt(wanR)}, DNS ${fmt(dnsR)}; packet loss ${Math.max(gwKnown ? gwL : 0, wanL).toFixed(0)}%. Every hop is inside its normal operating envelope.`,
      'No action needed. Use the Chaos Simulation bar to see how WiFi-Doctor diagnoses real faults.');
  }
  private wifiEvidence(w: WifiInfo): [string, string, number] {
    if (!w.is_wireless) return ['', '', 0];
    const weak = w.rssi_dbm != null && w.rssi_dbm < S.wifi_weak_rssi_dbm;
    const on24 = w.band === '2.4 GHz';
    if (!(weak || on24)) return ['', '', 0];
    const signal = w.rssi_dbm != null ? `${w.rssi_dbm} dBm` : 'unknown strength';
    let where = w.band ? ` on ${w.band}` : '';
    if (w.channel != null) where += ` channel ${w.channel}`;
    const label = weak ? 'Weak Wi-Fi signal' : 'Wi-Fi signal';
    const text = ` Physical layer: ${weak ? 'weak Wi-Fi signal' : 'Wi-Fi signal'} (${signal})${where}.`;
    const action = weak && on24 ? `${label} (${signal})${where}: switch to 5 GHz or move closer to the router. `
      : weak ? `${label} (${signal})${where}: move closer to the router or remove obstructions. `
        : `You are on the congested 2.4 GHz band${w.channel ? ` channel ${w.channel}` : ''}: switch to 5 GHz. `;
    return [text, action, (weak ? 8 : 0) + (on24 ? 3 : 0)];
  }
}

// ---------------------------------------------------------------- recorder.py
const RANK = { HEALTHY: 0, WARNING: 1, CRITICAL: 2 } as const;
type PeakKey = 'gateway_rtt_ms' | 'gateway_loss_pct' | 'wan_rtt_ms' | 'wan_jitter_ms' | 'wan_loss_pct' | 'dns_ms' | 'dns_loss_pct' | 'download_mbps' | 'upload_mbps';
class Recorder {
  incidents: Incident[] = [];
  private open: Incident | null = null;
  private lastOpened = -Infinity;
  private streak = 0;
  private severity: Diagnosis['status'] = 'HEALTHY';
  private conf = 0;
  private metrics(f: TelemetryFrame): Record<PeakKey, number | null> {
    const h = f.hops, b = f.bandwidth;
    return {
      gateway_rtt_ms: h.gateway.recent_ms, gateway_loss_pct: h.gateway.recent_loss_pct, wan_rtt_ms: h.wan.recent_ms, wan_jitter_ms: h.wan.jitter_ms,
      wan_loss_pct: h.wan.recent_loss_pct, dns_ms: h.dns.recent_ms, dns_loss_pct: h.dns.recent_loss_pct,
      download_mbps: r2(b.download_mbps), upload_mbps: r2(b.upload_mbps),
    };
  }
  private merge(i: Incident, f: TelemetryFrame) {
    for (const [k, v] of Object.entries(this.metrics(f)) as [PeakKey, number | null][]) i[k] = i[k] == null ? v : v == null ? i[k] : Math.max(i[k]!, v);
    if (f.bandwidth.top_process?.name) i.top_process = f.bandwidth.top_process.name;
  }
  process(f: TelemetryFrame, suppress: boolean): { event: 'opened' | 'updated' | 'closed'; incident: Incident } | null {
    if (suppress) return null;
    const d = f.diagnosis;
    if (d.status === 'HEALTHY') {
      if (!this.open) return null;
      this.streak += 1;
      if (this.streak < S.incident_recovery_ticks) return null;
      const i = this.open;
      i.resolved_at = new Date(f.timestamp * 1000).toISOString();
      i.duration_s = Math.round((f.timestamp * 1000 - Date.parse(i.started_at)) / 100) / 10;
      this.open = null; this.streak = 0; this.severity = 'HEALTHY';
      return { event: 'closed', incident: { ...i } };
    }
    this.streak = 0;
    if (!this.open) {
      if (f.timestamp - this.lastOpened < S.incident_cooldown_s) return null;
      const i: Incident = {
        id: this.incidents.length + 1, started_at: new Date(f.timestamp * 1000).toISOString(), resolved_at: null, duration_s: null,
        severity: d.status as Incident['severity'], root_cause_layer: d.root_cause_layer, confidence_score: d.confidence_score, title: d.title,
        explanation: d.explanation, recommended_action: d.recommended_action, gateway_ip: f.network.gateway_ip, wan_target: f.hops.wan.target,
        dns_server: f.network.dns_server, probe_backend: f.network.probe_backend, gateway_rtt_ms: null, gateway_loss_pct: null, wan_rtt_ms: null,
        wan_jitter_ms: null, wan_loss_pct: null, dns_ms: null, dns_loss_pct: null, download_mbps: null, upload_mbps: null, top_process: null,
        simulated: f.chaos_mode !== 'none', chaos_mode: f.chaos_mode,
      };
      this.merge(i, f);
      this.incidents.push(i);
      this.open = i; this.lastOpened = f.timestamp; this.severity = d.status; this.conf = d.confidence_score;
      return { event: 'opened', incident: { ...i } };
    }
    const i = this.open;
    this.merge(i, f);
    const escalate = RANK[d.status] > RANK[this.severity] || (d.status === this.severity && d.confidence_score >= this.conf + 10);
    if (!escalate) return null;
    this.severity = d.status; this.conf = d.confidence_score;
    Object.assign(i, { severity: d.status, root_cause_layer: d.root_cause_layer, confidence_score: d.confidence_score, title: d.title, explanation: d.explanation, recommended_action: d.recommended_action });
    if (f.chaos_mode !== 'none') Object.assign(i, { simulated: true, chaos_mode: f.chaos_mode });
    return { event: 'updated', incident: { ...i } };
  }
}

// ---------------------------------------------------------------- stress_test.py
const GRADES: [number, StressTestResult['grade']][] = [[5, 'A+'], [30, 'A'], [60, 'B'], [200, 'C'], [400, 'D']];
const gradeFor = (inf: number | null) => { if (inf == null) return 'F'; for (const [l, g] of GRADES) if (inf < l) return g; return 'F'; };
const SQM = "Your router lets queues grow under load. Enable Smart Queue Management (SQM) with fq_codel or CAKE, set the shaper to about 85-95% of your measured speed, and turn on QoS for calls and games. Many ISP routers lack SQM; an OpenWrt, pfSense/OPNsense or 'gaming' router fixes it.";
interface Sample { gateway: number | null; wan: number | null }
function computeResult(un: Sample[], loaded: Sample[], pd: number, pu: number, bd: number, bu: number): StressTestResult {
  const avg = (v: (number | null)[]) => { const x = v.filter((n): n is number => n != null); return x.length ? mean(x) : null; };
  const mp = (v: (number | null)[]): [number | null, number | null] => { const x = v.filter((n): n is number => n != null); return x.length ? [median(x), pct(x, 95)] : [null, null]; };
  const unGw = avg(un.map((s) => s.gateway)), unWan = avg(un.map((s) => s.wan));
  const [gwMed, gwP95] = mp(loaded.map((s) => s.gateway)), [wanMed, wanP95] = mp(loaded.map((s) => s.wan));
  let ref: 'wan' | 'gateway' = 'wan', base = unWan, under = wanMed;
  if (base == null || (under == null && gwMed != null)) { ref = 'gateway'; base = unGw; under = gwMed; }
  const lost = loaded.filter((s) => (ref === 'wan' ? s.wan : s.gateway) == null).length;
  const inflation = under != null && base != null ? Math.max(0, under - base) : null;
  const grade = !loaded.length || base == null ? '?' : gradeFor(inflation);
  return {
    grade, unloaded_gateway_ms: r2(unGw, 1), unloaded_wan_ms: r2(unWan, 1), loaded_gateway_median_ms: r2(gwMed, 1), loaded_gateway_p95_ms: r2(gwP95, 1),
    loaded_wan_median_ms: r2(wanMed, 1), loaded_wan_p95_ms: r2(wanP95, 1), inflation_ms: r2(inflation, 1),
    inflation_multiplier: under != null && base ? r2(under / base, 2) : null, peak_download_mbps: r2(pd, 1)!, peak_upload_mbps: r2(pu, 1)!,
    bytes_downloaded: bd, bytes_uploaded: bu, loaded_samples: loaded.length, lost_samples: lost, endpoint: 'speed.cloudflare.com (simulated)',
    recommendation: ['C', 'D', 'F'].includes(grade) ? SQM : null, reference_hop: ref,
  };
}

// ---------------------------------------------------------------- the in-browser service (service.py)
type Listener = (m: ServerMessage) => void;
class DemoService {
  private net = new HomeNetwork();
  private chaos = new Chaos();
  private analyzer = new Analyzer();
  private recorder = new Recorder();
  private history: TelemetryFrame[] = [];
  private listeners = new Set<Listener>();
  private now = Date.now() / 1000;
  private stress: StressTestStatus = { state: 'idle', test_id: null, started_at: null, finished_at: null, duration_s: S.stress_duration_s, progress: 0, live_download_mbps: 0, live_upload_mbps: 0, result: null, error: null, diagnostics: [] };
  private run: { started: number; unloaded: Sample[]; loaded: Sample[]; peaks: [number, number]; bytes: [number, number] } | null = null;
  private quietUntil = 0;
  private stressActive = false;

  constructor() {
    // Warm-up: ten minutes of this network in virtual time, so the baselines are learned
    // and the incident log already holds two chaos drills (marked as simulated).
    const end = Date.now() / 1000;
    const start = end - 600;
    const ticks = Math.floor(600 / S.probe_interval_s);
    for (let i = 0; i < ticks; i++) {
      const t = start + i * S.probe_interval_s;
      if (Math.abs(t - (start + 170)) < 0.75) this.chaos.set('dns_slowdown', t);
      if (Math.abs(t - (start + 215)) < 0.75) this.chaos.set('none', t);
      if (Math.abs(t - (start + 330)) < 0.75) this.chaos.set('wifi_lag', t);
      if (Math.abs(t - (start + 372)) < 0.75) this.chaos.set('none', t);
      this.tick(t, false);
    }
    this.now = end;
    setInterval(() => this.tick(Date.now() / 1000, true), S.probe_interval_s * 1000);
  }

  private tick(ts: number, live: boolean) {
    this.now = ts;
    let probes = this.net.probe();
    let bw = this.net.bandwidth();
    [probes, bw] = this.chaos.apply(probes, bw);
    const wifi = this.chaos.applyWifi(this.net.wifi());
    const running = this.stress.state === 'running';
    if (running) { this.quietUntil = ts + 2 * S.probe_interval_s; this.stressActive = true; }
    else if (this.stressActive) { this.stressActive = false; this.analyzer.reset(); }
    const selfLoaded = running || ts < this.quietUntil;
    const frame = this.analyzer.ingest(probes, bw, this.chaos.mode, wifi, ts, !selfLoaded);
    this.history.push(frame);
    if (this.history.length > S.history_frames) this.history.shift();
    if (running && this.run && ts - this.run.started >= S.warmup_s) this.run.loaded.push({ gateway: frame.hops.gateway.current_ms, wan: frame.hops.wan.current_ms });
    if (live) this.emit({ type: 'telemetry', frame });
    const ev = this.recorder.process(frame, selfLoaded);
    if (ev && live) this.emit({ type: 'incident', ...ev });
  }

  private emit(m: ServerMessage) { this.listeners.forEach((l) => l(m)); }
  subscribe(l: Listener) {
    this.listeners.add(l);
    l({ type: 'snapshot', frames: [...this.history], stress_test: { ...this.stress } });
    return () => { this.listeners.delete(l); };
  }

  setChaos(mode: ChaosMode): ChaosState {
    if (this.stress.state === 'running') throw new Error('409 Conflict: a bufferbloat test is running');
    this.chaos.set(mode, Date.now() / 1000);
    this.emit({ type: 'chaos', mode, since: this.chaos.since });
    return { mode, since: this.chaos.since, available: ['none', 'wifi_lag', 'isp_loss', 'dns_slowdown', 'bufferbloat'] };
  }

  startStressTest(): StressTestStatus {
    if (this.stress.state === 'running') throw new Error('409 Conflict: A bufferbloat test is already running.');
    if (this.chaos.mode !== 'none') throw new Error('409 Conflict: Disable the chaos simulation before running a real stress test.');
    const t0 = Date.now() / 1000;
    this.run = { started: t0, unloaded: this.history.slice(-5).map((f) => ({ gateway: f.hops.gateway.current_ms, wan: f.hops.wan.current_ms })), loaded: [], peaks: [0, 0], bytes: [0, 0] };
    this.stress = { ...this.stress, state: 'running', test_id: Math.random().toString(16).slice(2, 10), started_at: t0, finished_at: null, progress: 0, result: null, error: null, diagnostics: [] };
    // This simulated router has no SQM: under load its buffer adds ~60-110 ms (grade C).
    const ramp = window.setInterval(() => {
      const el = Date.now() / 1000 - t0;
      const run = this.run!;
      const k = Math.min(1, el / 1.2);
      const down = (84 + U(-6, 6)) * k, up = (17 + U(-1.5, 1.5)) * k;
      this.net.loadMbps = [down, up];
      this.net.loadDelay = U(60, 110) * k;
      run.peaks = [Math.max(run.peaks[0], down), Math.max(run.peaks[1], up)];
      run.bytes = [run.bytes[0] + Math.round((down * 1e6 * 0.5) / 8), run.bytes[1] + Math.round((up * 1e6 * 0.5) / 8)];
      this.stress = { ...this.stress, progress: Math.min(1, el / S.stress_duration_s), live_download_mbps: down, live_upload_mbps: up };
      if (el >= S.stress_duration_s) {
        window.clearInterval(ramp);
        this.net.loadMbps = [0, 0];
        this.net.loadDelay = 0;
        this.stress = {
          ...this.stress, state: 'completed', progress: 1, live_download_mbps: 0, live_upload_mbps: 0, finished_at: Date.now() / 1000,
          result: computeResult(run.unloaded, run.loaded, run.peaks[0], run.peaks[1], run.bytes[0], run.bytes[1]),
        };
      }
      this.emit({ type: 'stress_test', status: { ...this.stress } });
    }, 500);
    this.emit({ type: 'stress_test', status: { ...this.stress } });
    return { ...this.stress };
  }

  incidents(page: number, pageSize: number, realOnly: boolean): IncidentPage {
    const all = this.recorder.incidents.filter((i) => !realOnly || !i.simulated).slice().reverse();
    const pages = Math.max(1, Math.ceil(all.length / pageSize));
    return { items: all.slice((page - 1) * pageSize, page * pageSize).map((i) => ({ ...i })), total: all.length, page, page_size: pageSize, pages };
  }

  csv(realOnly: boolean) {
    const cols: (keyof Incident)[] = ['id', 'started_at', 'resolved_at', 'duration_s', 'severity', 'root_cause_layer', 'confidence_score', 'title', 'gateway_rtt_ms', 'gateway_loss_pct', 'wan_rtt_ms', 'wan_jitter_ms', 'wan_loss_pct', 'dns_ms', 'dns_loss_pct', 'download_mbps', 'upload_mbps', 'top_process', 'simulated', 'chaos_mode'];
    const cell = (v: unknown) => (v == null ? '' : /[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));
    const rows = this.recorder.incidents.filter((i) => !realOnly || !i.simulated).map((i) => cols.map((c) => cell(i[c])).join(','));
    return [cols.join(','), ...rows].join('\n');
  }
}

let service: DemoService | null = null;
export const demoService = () => (service ??= new DemoService());
