import type * as THREE from 'three';

/**
 * 開発用の自動計測（?bench=1、#39）。決まった場所へ移り、部分を 1 つずつ消して、コマの時間（中央・遅い 5%）を測る。
 * 結果は開発サーバーへ送る（vite.config.ts の bench-sink → .bench/results.jsonl）。利用者は開いて待つだけ。
 */
export interface BenchHooks {
  setView(x: number, y: number, z: number, yaw: number, pitch: number, walk: boolean): void;
  setOff(part: string, off: boolean): void;
  ready(): boolean;
  info(): Record<string, unknown>;
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

function frames(seconds: number): Promise<number[]> {
  return new Promise((resolve) => {
    const ts: number[] = [];
    let last = performance.now();
    const end = last + seconds * 1000;
    const tick = (now: number) => {
      ts.push(now - last);
      last = now;
      if (now < end) requestAnimationFrame(tick);
      else resolve(ts.slice(2));
    };
    requestAnimationFrame(tick);
  });
}

export async function runBench(h: BenchHooks, renderer: THREE.WebGLRenderer, status: (s: string) => void): Promise<void> {
  const views: [string, number, number, number, number, number, boolean][] = [
    ['forest_walk', 2442, 200, -2130, 0, -0.05, true],
    ['forest_above', 300, 282, 500, 0, -0.42, false],
    ['sky_high', 300, 900, 500, 0, -0.35, false],
  ];
  const parts = ['none', 'trees', 'real', 'grass', 'water', 'far'];
  const result: Record<string, unknown> = { ua: navigator.userAgent, dpr: devicePixelRatio, size: [renderer.domElement.width, renderer.domElement.height], ...h.info() };
  for (const [name, x, y, z, yaw, pitch, walk] of views) {
    h.setView(x, y, z, yaw, pitch, walk);
    status(`${name}: loading`);
    const t0 = performance.now();
    while (!h.ready() && performance.now() - t0 < 30000) await wait(200);
    await wait(2500);
    for (const part of parts) {
      if (part !== 'none') h.setOff(part, true);
      status(`${name}: ${part === 'none' ? 'all' : 'no ' + part}`);
      await wait(600);
      const ts = (await frames(3)).sort((a, b) => a - b);
      const med = ts[Math.floor(ts.length / 2)], p95 = ts[Math.floor(ts.length * 0.95)];
      result[`${name}.${part === 'none' ? 'all' : 'no_' + part}`] = `${med.toFixed(1)} / ${p95.toFixed(1)} ms`;
      if (part !== 'none') h.setOff(part, false);
    }
  }
  status('sending');
  await fetch('/__bench', { method: 'POST', body: JSON.stringify(result) }).catch(() => undefined);
  status('done — thank you');
}
