// Kleiner Hardware-Monitor: freier RAM, CPU, Swap und (falls vorhanden) NVIDIA-GPU.
// Liest nur /proc und ruft höchstens alle 5 s nvidia-smi auf.
const fs = require('fs');
const { execFile } = require('child_process');

const GB = 1073741824;
const gb = n => (n / GB).toFixed(1).replace('.', ',');

let prevCpu = null;
function cpuPercent() {
  try {
    const l = fs.readFileSync('/proc/stat', 'utf8').split('\n')[0].trim().split(/\s+/).slice(1).map(Number);
    const idle = l[3] + (l[4] || 0);
    const total = l.reduce((a, b) => a + b, 0);
    let p = 0;
    if (prevCpu) {
      const dt = total - prevCpu.total, di = idle - prevCpu.idle;
      p = dt > 0 ? Math.round(100 * (1 - di / dt)) : 0;
    }
    prevCpu = { idle, total };
    return Math.max(0, Math.min(100, p));
  } catch { return 0; }
}

function readMem() {
  try {
    const t = fs.readFileSync('/proc/meminfo', 'utf8');
    const g = k => { const m = t.match(new RegExp('^' + k + ':\\s+(\\d+)', 'm')); return m ? Number(m[1]) * 1024 : 0; };
    const total = g('MemTotal'), avail = g('MemAvailable');
    const swapTotal = g('SwapTotal'), swapFree = g('SwapFree');
    return { total, avail, used: total - avail, swapUsed: swapTotal - swapFree, swapTotal };
  } catch { return { total: 0, avail: 0, used: 0, swapUsed: 0, swapTotal: 0 }; }
}

// --- GPU (nur NVIDIA, optional, nie mehrere Aufrufe gleichzeitig) ---
let gpu = null, gpuOK = true, gpuBusy = false, gpuFails = 0, gpuTimer = null;
function pollGpu() {
  if (!gpuOK || gpuBusy) return;
  gpuBusy = true;
  execFile('nvidia-smi',
    ['--query-gpu=utilization.gpu,memory.used,memory.total', '--format=csv,noheader,nounits'],
    { timeout: 2000 },
    (err, out) => {
      gpuBusy = false;
      if (err) {
        gpu = null;
        if (err.code === 'ENOENT' || ++gpuFails >= 3) gpuOK = false; // nicht vorhanden oder Treiber zickt: in Ruhe lassen
        return;
      }
      gpuFails = 0;
      const [u, mu, mt] = out.trim().split('\n')[0].split(',').map(s => Number(s.trim()));
      gpu = Number.isFinite(u) ? { util: u, memUsed: mu * 1048576, memTotal: mt * 1048576 } : null;
    });
}

function start() {
  cpuPercent();   // erster Aufruf nur zum Initialisieren
  pollGpu();
  gpuTimer = setInterval(pollGpu, 5000);
}
function stop() { if (gpuTimer) clearInterval(gpuTimer); }

function sample() {
  return { cpu: cpuPercent(), mem: readMem(), gpu };
}

// Kurztext für Titelleiste und Tooltip
function format(s) {
  const m = s.mem;
  const parts = [`RAM frei ${gb(m.avail)} von ${gb(m.total)} GB`, `CPU ${s.cpu} %`];
  if (s.gpu) parts.push(`GPU ${s.gpu.util} %`);
  if (m.swapUsed > 256 * 1048576) parts.push(`Swap ${gb(m.swapUsed)} GB`);
  return (m.avail < 0.8 * GB ? '⚠ ' : '') + parts.join(' · ');
}

// Mehrzeilig für das Tray-Menü
function lines(s) {
  const m = s.mem;
  const pct = m.total ? Math.round(100 * m.used / m.total) : 0;
  const out = [
    `RAM: ${gb(m.used)} von ${gb(m.total)} GB belegt (${pct} %)`,
    `Frei: ${gb(m.avail)} GB`,
    `CPU: ${s.cpu} %`
  ];
  if (s.gpu) out.push(`GPU: ${s.gpu.util} %, ${gb(s.gpu.memUsed)} von ${gb(s.gpu.memTotal)} GB`);
  if (m.swapTotal) out.push(`Swap: ${gb(m.swapUsed)} von ${gb(m.swapTotal)} GB`);
  return out;
}

module.exports = { start, stop, sample, format, lines, gb, GB };
