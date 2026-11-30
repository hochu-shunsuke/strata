import { type StepData, sliceStepsData } from './dsp.ts';

/**
 * 足音の録音から、1 歩ずつの音を切り出す（2026-11-30）。計算は audio/dsp.ts の sliceStepsData（ゲームでは裏の Worker で、audio/dspClient.ts）。
 * 聞き比べのページ（src/soundListen.ts）は、この画面側の版をそのまま使う。
 */
/** 1 歩の音。attack は一番大きい所の少し前（秒、buffer の始まりから）。着地のように瞬間が大事なときはここから鳴らす。 */
export interface StepSound {
  buffer: AudioBuffer;
  attack: number;
}

/** 切り出した数を AudioBuffer にする。 */
export function toStepSounds(ctx: BaseAudioContext, steps: StepData[], sr: number): StepSound[] {
  return steps.map(({ data, attack }) => {
    const b = ctx.createBuffer(1, data.length, sr);
    b.copyToChannel(data as Float32Array<ArrayBuffer>, 0);
    return { buffer: b, attack };
  });
}

export function sliceSteps(ctx: BaseAudioContext, src: AudioBuffer): StepSound[] {
  return toStepSounds(ctx, sliceStepsData(src.getChannelData(0), src.sampleRate), src.sampleRate);
}
