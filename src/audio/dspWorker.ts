/**
 * 音の数値の計算を、画面とは別の裏の糸で（issue #36）。audio/dspClient.ts から呼ぶ。
 */
import { impulseData, loopData, noiseData, sliceStepsData } from './dsp.ts';

export type DspRequest =
  | { id: number; op: 'noise'; sampleRate: number; seconds: number; kind: 'white' | 'brown' }
  | { id: number; op: 'impulse'; sampleRate: number; seconds: number; decay: number }
  | { id: number; op: 'loop'; x: Float32Array; sampleRate: number; fade: number }
  | { id: number; op: 'steps'; x: Float32Array; sampleRate: number };

self.onmessage = (ev: MessageEvent<DspRequest>) => {
  const r = ev.data;
  const post = (result: unknown, transfer: Transferable[]) => (self as unknown as Worker).postMessage({ id: r.id, result }, transfer);
  if (r.op === 'noise') {
    const d = noiseData(r.sampleRate, r.seconds, r.kind);
    post(d, [d.buffer]);
  } else if (r.op === 'impulse') {
    const d = impulseData(r.sampleRate, r.seconds, r.decay);
    post(d, [d[0].buffer, d[1].buffer]);
  } else if (r.op === 'loop') {
    const d = loopData(r.x, r.sampleRate, r.fade);
    post(d, [d.buffer]);
  } else {
    const steps = sliceStepsData(r.x, r.sampleRate);
    post(steps, steps.map((s) => s.data.buffer));
  }
};
