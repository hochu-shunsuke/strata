import { mulberry32 } from '../gen/rng.ts';
import { weatherUniforms } from './weather.ts';

/**
 * 島の天気の移り変わり（issue #16、2026-11-30）。実験ページ /weather.html で見比べた 4 種類（利用者「全種類いい」）を、
 * 島の 1 日（今は 1 時間）ごとに 1 つ引いて流す。時刻と同じく、STYLE のタイルで今日の天気をすぐ選び直せる
 * （次の日からはまた引く）。表示だけのものなので決定性の決まりの外（同じ島でも開くたびに同じとは限らない）。
 *
 *   CLEAR : 靄なし、ふつうの風
 *   MIST  : 朝もや（浜と低地に薄く）か谷の霧。夜明けに濃く、9〜10 時台に消える。風は弱い（靄は風があると溜まらない）
 *   FOG   : 深い霧。昼前まで残る。ほぼ無風
 *   WINDY : 強い風（木と草が大きく揺れ、風の音が強い）。靄なし
 * 霧と風は一緒にしない（本物も、風が吹くと靄は散る）。
 */
export type WeatherKind = 'clear' | 'mist' | 'fog' | 'windy';

interface Mist {
  /** 1 = 陸の霧（陸の上だけ）、0 = 海霧（海にも一面）。 */
  land: number;
  density: number;
  base: number;
  thick: number;
  white: number;
}

// /weather.html のプリセットの値（MORNING MIST・VALLEY FOG・THICK FOG）。
const MORNING_MIST: Mist = { land: 1, density: 0.006, base: 2, thick: 18, white: 0.6 };
const VALLEY_FOG: Mist = { land: 1, density: 0.01, base: 20, thick: 30, white: 0.7 };
// 深い霧は海霧（沖から浜へ押し寄せ、海にも島にも一面に）。
const THICK_FOG: Mist = { land: 0, density: 0.02, base: 60, thick: 80, white: 0.4 };
const NO_MIST: Mist = { land: 1, density: 0, base: 2, thick: 18, white: 0.6 };

interface Day {
  kind: WeatherKind;
  mist: Mist;
  /** その日の風の強さの中心（1 が今までの揺れ）。 */
  wind: number;
  /** STYLE のタイルで選んだ日は、時刻で薄れさせずに選んだ天気のまま。 */
  chosen: boolean;
}

/** 日が替わる時刻（夜明け前。朝の靄がその日のものになるように）。 */
const DAY_START = 3;
/** 引く割合（晴れが多め。霧の日はまれ）。 */
const ODDS: [WeatherKind, number][] = [
  ['clear', 0.45],
  ['mist', 0.3],
  ['fog', 0.1],
  ['windy', 0.15],
];

const smooth = (a: number, b: number, x: number): number => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

export class WeatherCycle {
  /** 実験ページがつまみで直接動かしている間は、ここからは書かない。 */
  manual = false;
  private readonly rand: () => number;
  private day: Day;
  private prevHour = -1;
  /** 今の靄と風（目標へ少しずつ寄せる。タイルを押しても急に変わらない）。 */
  private now = { ...NO_MIST, wind: 1 };
  private t = 0;
  /** 次のコマで目標へ一気に替える（タイルで選んだとき）。 */
  private snap = false;

  constructor(seed: number) {
    this.rand = mulberry32((seed ^ 0x5eed7a1d) >>> 0 || 1);
    // 最初の日は晴れか朝もや（開いてすぐ深い霧で何も見えない、を避ける）。
    this.day = this.make(this.rand() < 0.6 ? 'clear' : 'mist', false);
  }

  get kind(): WeatherKind {
    return this.day.kind;
  }

  /** STYLE のタイル: 今日の天気をこれにする（次の日からはまた引く）。 */
  choose(kind: WeatherKind): void {
    this.day = this.make(kind, true);
    // 選んだらすぐ替える（少しずつ寄せると、島を見下ろす画面では変わったのが分からなかった、利用者 2026-11-30）。
    this.snap = true;
  }

  private make(kind: WeatherKind, chosen: boolean): Day {
    const r = this.rand();
    switch (kind) {
      case 'clear':
        return { kind, mist: NO_MIST, wind: 0.8 + r * 0.5, chosen };
      case 'mist':
        // 選んだ日は谷の霧（朝もやは浜の上に薄く 20m ほどで、空から見下ろすとほとんど見えない）。
        return { kind, mist: chosen || r < 0.5 ? VALLEY_FOG : MORNING_MIST, wind: 0.3 + r * 0.3, chosen };
      case 'fog':
        return { kind, mist: THICK_FOG, wind: 0.3, chosen };
      case 'windy':
        return { kind, mist: NO_MIST, wind: 2 + r * 1, chosen };
    }
  }

  private pick(): WeatherKind {
    let x = this.rand();
    for (const [k, p] of ODDS) {
      if ((x -= p) < 0) return k;
    }
    return 'clear';
  }

  /** 毎コマ。hour は島の時刻（0..24）。 */
  update(dt: number, hour: number): void {
    this.t += dt;
    // 時刻が流れて夜明け前を越えたら、次の日の天気を引く（タイルで時刻を飛ばしたときは替えない）。
    if (this.prevHour >= 0 && this.prevHour < DAY_START && hour >= DAY_START && hour - this.prevHour < 1) {
      this.day = this.make(this.pick(), false);
    }
    this.prevHour = hour;
    if (this.manual) return;

    // 靄の濃さ: 夜明け前から濃くなり、朝もやは 9〜10 時半、深い霧は昼前に消える。選んだ日は時刻に関係なくそのまま。
    const m = this.day.mist;
    let k = 1;
    if (!this.day.chosen && m.density > 0) {
      const fadeEnd = this.day.kind === 'fog' ? 12.5 : 10.5;
      k = smooth(DAY_START - 1, DAY_START + 2, hour) * (1 - smooth(fadeEnd - 2, fadeEnd, hour));
    }
    // 風: その日の中心のまわりをゆっくり揺れる（数分で 2 割ほど）。
    const sway = 1 + 0.2 * Math.sin(this.t * 0.011) * Math.sin(this.t * 0.0037 + 1.3);
    const target = { land: m.land, density: m.density * k, base: m.base, thick: m.thick, white: m.white, wind: this.day.wind * sway };
    // 目標へ寄せる（約 6 秒で 6 割）。靄の高さと厚みも一緒に動かすので、種類が替わっても跳ばない。
    const a = this.snap ? 1 : 1 - Math.exp(-dt / 6);
    this.snap = false;
    const n = this.now;
    n.density += (target.density - n.density) * a;
    n.land += (target.land - n.land) * a;
    n.base += (target.base - n.base) * a;
    n.thick += (target.thick - n.thick) * a;
    n.white += (target.white - n.white) * a;
    n.wind += (target.wind - n.wind) * a;
    const u = weatherUniforms;
    u.uMistDensity.value = n.density;
    u.uMistLandK.value = n.land;
    u.uMistBase.value = n.base;
    u.uMistFalloff.value = n.thick;
    u.uMistBright.value = n.white;
    u.uWind.value = n.wind;
  }
}
