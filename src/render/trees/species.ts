import { PALETTE } from './palette.ts';
/**
 * 樹種の形の数字（Weber & Penn 1995 の作り方を簡単にしたもの）。木の高さを 1 とした単位で書き、置くときに size を掛ける。
 *
 * - shape: 樹冠の形の関数（Weber & Penn の ShapeRatio）。枝の長さを、幹の上のどこから出るかで決める
 * - baseSize: 枝の付いていない幹の下部の割合
 * - levels: 枝の段ごとの数字（本数・下向きの角度・長さの比・曲がり・上へ向かう力）
 * - rotate: 次の枝を幹の周りに回す角度（葉序。約 140°）
 * docs/references.md「木の形」に出典と考え方。
 */

export type LeafKind = 'broad' | 'needle' | 'pad' | 'palm';

export interface Level {
  /** 1 本の親から出る本数（長さ 1 あたり。親が短いと減る）。 */
  n: number;
  /** 親からの角度（度）と、そのばらつき。 */
  down: number;
  downV: number;
  /** 長さの比（親の長さに対して）。 */
  len: number;
  lenV: number;
  /** 枝全体の曲がり（度）。 */
  curve: number;
  /** 上へ向かう力（正で上へ、負で垂れる）。 */
  up: number;
}

export interface SpeciesSpec {
  id: string;
  name: string;
  /** 置くときの高さ（m）。 */
  size: number;
  shape: number;
  baseSize: number;
  /** 幹の長さ（木の高さに対して。ケヤキは低く分かれるので短い）。 */
  trunkLen: number;
  trunkRadius: number;
  /** 幹の曲がり（度）と傾き（度）。 */
  trunkCurve: number;
  lean: number;
  rotate: number;
  levels: Level[];
  leaf: LeafKind;
  /** 葉の房の大きさ（木の高さに対して）と、枝の長さ 1 あたりの房の数。 */
  leafSize: number;
  leafDensity: number;
  /** 色（sRGB）。 */
  bark: number;
  leafDark: number;
  leafLight: number;
  /** 乱数の種。 */
  seed: number;
}

/** Weber & Penn の ShapeRatio。ratio は 0（樹冠の上端）〜1（枝の付く一番下）。 */
export function shapeRatio(shape: number, ratio: number): number {
  const r = Math.max(0, Math.min(1, ratio));
  switch (shape) {
    case 0: return 0.2 + 0.8 * r; // 円錐（下ほど長い）
    case 1: return 0.2 + 0.8 * Math.sin(Math.PI * r); // 球
    case 2: return 0.2 + 0.8 * Math.sin(0.5 * Math.PI * r); // 半球
    case 3: return 1; // 円柱
    case 4: return 0.5 + 0.5 * r; // 先細りの円柱
    case 5: return r <= 0.7 ? r / 0.7 : (1 - r) / 0.3; // 炎
    case 6: return 1 - 0.8 * r; // 逆円錐（上ほど長い。扇・壺形）
    case 7: return r <= 0.7 ? 0.5 + 0.5 * r / 0.7 : 0.5 + 0.5 * (1 - r) / 0.3; // ゆるい炎
    default: return 1;
  }
}

export const SPECIES: SpeciesSpec[] = [
  {
    id: 'round', name: '丸い広葉樹', size: 12, shape: 7, baseSize: 0.32, trunkLen: 0.72, trunkRadius: 0.028, trunkCurve: 8, lean: 2, rotate: 140,
    levels: [
      { n: 11, down: 55, downV: 15, len: 0.55, lenV: 0.12, curve: -25, up: 0.5 },
      { n: 7, down: 45, downV: 15, len: 0.5, lenV: 0.1, curve: -20, up: 0.4 },
      { n: 5, down: 45, downV: 15, len: 0.45, lenV: 0.1, curve: 0, up: 0.2 },
    ],
    leaf: 'broad', leafSize: 0.11, leafDensity: 14, ...PALETTE.trees.round, seed: 11,
  },
  {
    // ケヤキ: 低い所で幹が分かれ、枝が斜め上へ広がる扇（壺）形。
    id: 'keyaki', name: 'ケヤキ', size: 16, shape: 6, baseSize: 0.85, trunkLen: 0.34, trunkRadius: 0.03, trunkCurve: 4, lean: 1, rotate: 140,
    levels: [
      { n: 9, down: 30, downV: 10, len: 1.55, lenV: 0.12, curve: 18, up: 0.15 },
      { n: 9, down: 40, downV: 15, len: 0.42, lenV: 0.1, curve: -10, up: 0.3 },
      { n: 5, down: 45, downV: 15, len: 0.42, lenV: 0.1, curve: 0, up: 0.2 },
    ],
    leaf: 'broad', leafSize: 0.085, leafDensity: 15, ...PALETTE.trees.keyaki, seed: 23,
  },
  {
    // 黒松: 傾いて曲がった幹、ほぼ水平な枝の先に平たい葉の層（パッド）。
    id: 'pine', name: '黒松', size: 11, shape: 2, baseSize: 0.42, trunkLen: 0.95, trunkRadius: 0.035, trunkCurve: 28, lean: 12, rotate: 140,
    levels: [
      { n: 9, down: 75, downV: 12, len: 0.42, lenV: 0.15, curve: 20, up: 0.25 },
      { n: 5, down: 50, downV: 20, len: 0.45, lenV: 0.12, curve: 0, up: 0.6 },
    ],
    leaf: 'pad', leafSize: 0.12, leafDensity: 9, ...PALETTE.trees.pine, seed: 37,
  },
  {
    // 杉: まっすぐな幹が頂上まで通り、短い枝が少し垂れる円錐（槍）形。
    id: 'sugi', name: '杉', size: 24, shape: 0, baseSize: 0.18, trunkLen: 1, trunkRadius: 0.022, trunkCurve: 0, lean: 0, rotate: 140,
    levels: [
      // 枝の長さ 0.24 → 0.205（2026-11-30）: 葉の板を大きくした分だけ外へはみ出すので、樹冠の広がりを前に揃える。
      { n: 46, down: 82, downV: 10, len: 0.205, lenV: 0.07, curve: -22, up: -0.25 },
      { n: 4, down: 45, downV: 15, len: 0.4, lenV: 0.1, curve: 0, up: 0 },
    ],
    // 葉は 2026-11-30 に粗くした（帯 18 → 5.5・大きさ 0.06 → 0.096）。前は 1 本 4,400 枚・1.1 万三角形で、
    // ほかの木（350〜850 枚）より桁違いに細かく、杉の森でスマホが重かった。細かさは葉の絵（render/terraTrees/materials.ts）に持たせる。
    // 帯 7 では前より葉が多く見えた（利用者、見比べページで）ので 5.5 に。
    leaf: 'needle', leafSize: 0.096, leafDensity: 5.5, ...PALETTE.trees.sugi, seed: 51,
  },
  {
    // ポプラ（美瑛の丘の一本木）: 枝が幹に沿って立ち上がる、下から 3 割が一番膨らむ紡錘形。
    // 2026-11-30: 枝を開いて長く（22° → 34°、0.22 → 0.34）、小枝を短く（0.45 → 0.3）。前は太さが同じ筒で、黒い小枝が外へ飛び出していた。
    // 幹は 0.97 → 0.88（先端が葉の上へ飛び出していた）。どちらも利用者の指摘。
    id: 'poplar', name: 'ポプラ', size: 20, shape: 5, baseSize: 0.12, trunkLen: 0.88, trunkRadius: 0.022, trunkCurve: 4, lean: 1, rotate: 140,
    levels: [
      { n: 30, down: 34, downV: 8, len: 0.34, lenV: 0.06, curve: 6, up: 0.5 },
      { n: 5, down: 30, downV: 10, len: 0.3, lenV: 0.1, curve: 0, up: 0.4 },
    ],
    leaf: 'broad', leafSize: 0.06, leafDensity: 16, ...PALETTE.trees.poplar, seed: 67,
  },
  // ---- 地方の木（strata #41、2026-12-01。実在する木を Weber & Penn の数字で） ----
  {
    // アカシア（サバンナの傘の木）: 低い所で幹が数本に分かれて斜め上へ伸び、先で水平に広がる平たい樹冠。
    // 高さの 1.5 倍ほど横へ広がる（細長く棚が重なった形になったので、枝を長く寝かせた）。
    id: 'acacia', name: 'アカシア', size: 9, shape: 3, baseSize: 0.95, trunkLen: 0.42, trunkRadius: 0.035, trunkCurve: 6, lean: 3, rotate: 140,
    levels: [
      { n: 5, down: 58, downV: 8, len: 1.9, lenV: 0.1, curve: 30, up: 0 },
      { n: 12, down: 85, downV: 10, len: 0.42, lenV: 0.1, curve: 0, up: -0.02 },
    ],
    leaf: 'pad', leafSize: 0.15, leafDensity: 9, ...PALETTE.trees.acacia, seed: 81,
  },
  {
    // 白樺: 白い細い幹が頂上近くまで通り、枝は短く少し垂れる。明るい葉。
    id: 'birch', name: '白樺', size: 15, shape: 7, baseSize: 0.3, trunkLen: 0.93, trunkRadius: 0.016, trunkCurve: 5, lean: 2, rotate: 140,
    levels: [
      { n: 24, down: 42, downV: 10, len: 0.3, lenV: 0.08, curve: -12, up: 0.3 },
      { n: 5, down: 40, downV: 15, len: 0.35, lenV: 0.1, curve: 0, up: 0.1 },
    ],
    leaf: 'broad', leafSize: 0.065, leafDensity: 13, ...PALETTE.trees.birch, seed: 91,
  },
  {
    // 枯れ木（ツンドラ・湿地・サバンナ）: 葉の無い枝だけ（葉は forest.ts で外す）。
    id: 'dead', name: '枯れ木', size: 10, shape: 7, baseSize: 0.35, trunkLen: 0.8, trunkRadius: 0.03, trunkCurve: 14, lean: 5, rotate: 140,
    levels: [
      { n: 8, down: 50, downV: 15, len: 0.5, lenV: 0.15, curve: -15, up: 0.3 },
      { n: 4, down: 45, downV: 15, len: 0.45, lenV: 0.12, curve: 10, up: 0.2 },
    ],
    leaf: 'broad', leafSize: 0.05, leafDensity: 1, ...PALETTE.trees.dead, seed: 101,
  },
  {
    // 低木の茂み（森の縁・草原・ツンドラ）: 地面近くから枝が分かれる丸い茂み。
    id: 'shrub', name: '低木', size: 3, shape: 1, baseSize: 0.05, trunkLen: 0.3, trunkRadius: 0.04, trunkCurve: 4, lean: 3, rotate: 140,
    levels: [
      { n: 8, down: 60, downV: 15, len: 0.95, lenV: 0.15, curve: -10, up: 0.35 },
      { n: 5, down: 45, downV: 15, len: 0.45, lenV: 0.1, curve: 0, up: 0.2 },
    ],
    leaf: 'broad', leafSize: 0.22, leafDensity: 14, ...PALETTE.trees.shrub, seed: 111,
  },
  {
    // 椰子（熱帯の浜）: 形は generatePalm。ここは色と葉の絵の種類だけ（island-maker と同じ）。
    id: 'palm', name: '椰子', size: 11, shape: 1, baseSize: 0.3, trunkLen: 0.86, trunkRadius: 0.02, trunkCurve: 0, lean: 0, rotate: 140,
    levels: [], leaf: 'palm', leafSize: 0.1, leafDensity: 10, ...PALETTE.trees.palm, seed: 71,
  },
  {
    // サボテン（砂漠・メサ、サワロ）: 形は generateCactus。
    id: 'cactus', name: 'サボテン', size: 7, shape: 1, baseSize: 0, trunkLen: 1, trunkRadius: 0.06, trunkCurve: 0, lean: 0, rotate: 0,
    levels: [], leaf: 'broad', leafSize: 0.1, leafDensity: 0, ...PALETTE.trees.cactus, seed: 121,
  },
];
