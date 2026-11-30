import type { StepData } from './dsp.ts';
import type { DspRequest } from './dspWorker.ts';

/**
 * 音の数値の計算を裏の Worker に頼む窓口（issue #36）。Worker は初めて使うときに作る。
 * **Worker の生成は文字列リテラル**（ファイルを動かしたら直す。型検査は気づかない）。
 */
let worker: Worker | null = null;
let nextId = 1;
const waiting = new Map<number, (v: unknown) => void>();

type Op<T extends DspRequest['op']> = Omit<Extract<DspRequest, { op: T }>, 'id' | 'op'>;

function call<T>(req: Omit<DspRequest, 'id'>, transfer: Transferable[] = []): Promise<T> {
  if (!worker) {
    worker = new Worker(new URL('./dspWorker.ts', import.meta.url), { type: 'module' });
    worker.onmessage = (ev: MessageEvent<{ id: number; result: unknown }>) => {
      waiting.get(ev.data.id)?.(ev.data.result);
      waiting.delete(ev.data.id);
    };
  }
  const id = nextId++;
  return new Promise<T>((resolve) => {
    waiting.set(id, resolve as (v: unknown) => void);
    worker!.postMessage({ ...req, id }, transfer);
  });
}

export const dsp = {
  noise: (r: Op<'noise'>) => call<Float32Array>({ op: 'noise', ...r }),
  impulse: (r: Op<'impulse'>) => call<[Float32Array, Float32Array]>({ op: 'impulse', ...r }),
  /** x は写しを送る（元の AudioBuffer の中身は手放さない）。 */
  loop: (r: Op<'loop'>) => call<Float32Array>({ op: 'loop', ...r }, [r.x.buffer]),
  steps: (r: Op<'steps'>) => call<StepData[]>({ op: 'steps', ...r }, [r.x.buffer]),
};
