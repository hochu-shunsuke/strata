import * as THREE from 'three';
import { mulberry32 } from '../../gen/rng.ts';
import { type SpeciesSpec, shapeRatio } from './species.ts';

/**
 * 写実寄りの木を、樹種の数字（species.ts）から作る。Weber & Penn 1995 の作り方を簡単にしたもの:
 * 幹 → 枝（段ごとに本数・角度・長さ・曲がり、葉序 140°）→ 最後の段の枝に葉の房（絵の板）。
 *
 * 作りの細かさ（variant）を変えて、見た目と重さを比べる:
 *  A 細かい:  枝 3 段、小さい房をたくさん（いまの写実寄りに近い）
 *  B 房:      枝 2 段、葉 20 枚ほどの房の絵を大きめに（SpeedTree の「少なく・大きく」）
 *  C 芯＋房:  枝 2 段、樹冠の中に暗い塊（隙間の向こうが空に抜けない）＋ 外側だけ房
 *  D 写真:    B を 8 方向から撮った 1 枚の板（インポスター、trees/impostor.ts）
 */

export type VariantId = 'A' | 'B' | 'C' | 'D' | 'L';

export interface VariantSpec {
  id: VariantId;
  name: string;
  note: string;
  levels: number;
  radial: number[];
  curveRes: number[];
  /** 房の大きさの倍率と数の倍率。 */
  leafScale: number;
  leafCount: number;
  /** 房の絵の細かさ（葉の枚数の目安）: 'twig' 小枝 / 'cluster' 房。 */
  leafTex: 'twig' | 'cluster';
  /** 樹冠の芯の塊。 */
  core: boolean;
  /** 房を樹冠の外側だけに置く（中心からの距離の割合がこれ以上）。 */
  shellOnly: number;
}

export const VARIANTS: VariantSpec[] = [
  { id: 'A', name: 'A 細かい', note: '枝 3 段・小さい房をたくさん。近くで一番本物らしいが重い', levels: 3, radial: [8, 5, 4, 3], curveRes: [8, 5, 3, 2], leafScale: 1.0, leafCount: 2.0, leafTex: 'twig', core: false, shellOnly: 0 },
  { id: 'B', name: 'B 房', note: '枝 2 段・葉 20 枚ほどの房の絵を大きめに。少なく・大きく', levels: 2, radial: [6, 4, 3], curveRes: [5, 3, 2], leafScale: 1.9, leafCount: 0.75, leafTex: 'cluster', core: false, shellOnly: 0 },
  { id: 'C', name: 'C 芯＋房', note: '樹冠の中に暗い塊、外側だけに房。隙間が空に抜けず、一番軽い立体', levels: 2, radial: [5, 3, 3], curveRes: [4, 3, 2], leafScale: 2.1, leafCount: 0.45, leafTex: 'cluster', core: true, shellOnly: 0.5 },
  // strata（2026-12-01、#39）: B を軽くしたもの。幹と枝が 1 本の半分以上の三角形を使っていた（杉 2,650 / 4,950）が、
  // ほとんど葉に隠れて見えない。筒の断面を減らし、葉に隠れる小枝（2 段目より先）は筒を作らない（葉の房は付ける）。
  // 房は少し大きく・少なく（前に「葉が少なく見える」と言われたので控えめに）。
  { id: 'L', name: 'L 軽い', note: 'B の幹と枝を簡単に、小枝の筒を作らない。房は少し大きく少なく', levels: 2, radial: [5, 3, 0], curveRes: [4, 2, 2], leafScale: 2.1, leafCount: 0.6, leafTex: 'cluster', core: false, shellOnly: 0 },
  { id: 'D', name: 'D 写真', note: 'B を 8 方向から撮った 1 枚の板。遠くの木用（近くでは平たさが分かる）', levels: 2, radial: [6, 4, 3], curveRes: [5, 3, 2], leafScale: 1.9, leafCount: 0.75, leafTex: 'cluster', core: false, shellOnly: 0 },
];

export interface TreeParts {
  bark: THREE.BufferGeometry;
  leaves: THREE.BufferGeometry;
  core: THREE.BufferGeometry | null;
  /** 樹冠の大きさ（木の高さ 1 に対して）。写真を撮る枠に使う。 */
  radius: number;
}

const srgb = (hex: number) => new THREE.Color().setHex(hex, THREE.SRGBColorSpace);

class Mesh {
  pos: number[] = [];
  nor: number[] = [];
  col: number[] = [];
  uv: number[] = [];
  /** 揺れの重み（幹の根元 0 → 枝先・葉 1）。 */
  sway: number[] = [];
  idx: number[] = [];
  vert(p: THREE.Vector3, n: THREE.Vector3, c: THREE.Color, u: number, v: number, sway: number): number {
    this.pos.push(p.x, p.y, p.z);
    this.nor.push(n.x, n.y, n.z);
    this.col.push(c.r, c.g, c.b);
    this.uv.push(u, v);
    this.sway.push(sway);
    return this.pos.length / 3 - 1;
  }
  build(): THREE.BufferGeometry {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(this.pos, 3));
    g.setAttribute('normal', new THREE.Float32BufferAttribute(this.nor, 3));
    g.setAttribute('color', new THREE.Float32BufferAttribute(this.col, 3));
    g.setAttribute('uv', new THREE.Float32BufferAttribute(this.uv, 2));
    g.setAttribute('aSway', new THREE.Float32BufferAttribute(this.sway, 1));
    g.setIndex(this.idx);
    g.computeBoundingSphere();
    return g;
  }
}

interface Stem {
  pts: THREE.Vector3[];
  radius: number[];
  level: number;
  length: number;
}

const UP = new THREE.Vector3(0, 1, 0);

export function generateTree(sp: SpeciesSpec, v: VariantSpec): TreeParts {
  const rng = mulberry32(sp.seed);
  const R = (a: number, b: number) => a + (b - a) * rng();
  const bark = new Mesh();
  const barkC = srgb(sp.bark);
  const stems: Stem[] = [];

  // 中心線を作る: 向きを少しずつ曲げ、上へ向かう力で起こす（または垂らす）。
  const grow = (start: THREE.Vector3, dir: THREE.Vector3, length: number, r0: number, level: number, curve: number, up: number): Stem => {
    const res = v.curveRes[Math.min(level, v.curveRes.length - 1)];
    const pts = [start.clone()];
    const d = dir.clone().normalize();
    const axis = new THREE.Vector3().crossVectors(d, UP);
    if (axis.lengthSq() < 1e-6) axis.set(1, 0, 0);
    axis.normalize();
    const segLen = length / res;
    for (let s = 0; s < res; s++) {
      d.applyAxisAngle(axis, THREE.MathUtils.degToRad(curve / res + R(-4, 4)));
      d.lerp(UP, up * 0.12).normalize();
      pts.push(pts[s].clone().addScaledVector(d, segLen));
    }
    const radius = pts.map((_, i) => r0 * (1 - 0.85 * (i / res)));
    const st = { pts, radius, level, length };
    stems.push(st);
    return st;
  };

  // 幹（傾き・曲がり）。
  const leanAxis = new THREE.Vector3(Math.cos(R(0, 6.28)), 0, Math.sin(R(0, 6.28))).normalize();
  const tdir = UP.clone().applyAxisAngle(leanAxis, THREE.MathUtils.degToRad(sp.lean));
  // 幹は頂上の少し手前で止める（先端は葉で包む）。
  const trunk = grow(new THREE.Vector3(0, -0.02, 0), tdir, sp.trunkLen * 0.92, sp.trunkRadius, 0, sp.trunkCurve, 0.1);

  // 枝を段ごとに。
  const children = (parent: Stem, depth: number) => {
    if (depth > v.levels) return;
    const L = sp.levels[depth - 1];
    if (!L) return;
    const pl = parent.length;
    const base = depth === 1 ? sp.baseSize * sp.trunkLen : 0.1 * pl;
    const count = Math.max(1, Math.round(L.n * (depth === 1 ? 1 : Math.min(1.4, pl / (sp.levels[depth - 2].len * 0.9)))));
    let rot = R(0, 360);
    for (let c = 0; c < count; c++) {
      const off = base + (pl - base) * ((c + R(0.15, 0.85)) / count);
      const t = off / pl;
      // 親の中心線のその位置。
      const fi = t * (parent.pts.length - 1);
      const i0 = Math.min(parent.pts.length - 2, Math.floor(fi));
      const pos = parent.pts[i0].clone().lerp(parent.pts[i0 + 1], fi - i0);
      const pdir = parent.pts[i0 + 1].clone().sub(parent.pts[i0]).normalize();
      // 長さ: 幹からの枝は樹冠の形、それより先は親の残りの長さに比例。
      let len: number;
      if (depth === 1) len = sp.trunkLen * L.len * shapeRatio(sp.shape, (pl - off) / Math.max(1e-3, pl - base));
      else len = L.len * (pl - 0.6 * off);
      len *= 1 + R(-L.lenV, L.lenV);
      if (len < 0.01) continue;
      // 向き: 親から down 度離し、親の周りに rotate 度ずつ回す（葉序）。
      rot += sp.rotate + R(-15, 15);
      const perp = new THREE.Vector3().crossVectors(pdir, Math.abs(pdir.y) > 0.9 ? new THREE.Vector3(1, 0, 0) : UP).normalize();
      perp.applyAxisAngle(pdir, THREE.MathUtils.degToRad(rot));
      const dir = pdir.clone().applyAxisAngle(perp, THREE.MathUtils.degToRad(L.down + R(-L.downV, L.downV)));
      const r0 = Math.max(0.0015, parent.radius[i0] * Math.min(0.75, len / pl + 0.15));
      const st = grow(pos, dir, len, r0, depth, L.curve, L.up);
      children(st, depth + 1);
    }
  };
  children(trunk, 1);

  // 幹と枝の筒。根元ほど揺れない。
  for (const st of stems) {
    const rs = v.radial[Math.min(st.level, v.radial.length - 1)];
    if (rs < 3) continue; // 筒を作らない段（作り L の小枝）
    const ring0 = bark.pos.length / 3;
    for (let i = 0; i < st.pts.length; i++) {
      const p = st.pts[i];
      const d = (i < st.pts.length - 1 ? st.pts[i + 1].clone().sub(p) : p.clone().sub(st.pts[i - 1])).normalize();
      const a = new THREE.Vector3().crossVectors(d, Math.abs(d.y) > 0.9 ? new THREE.Vector3(1, 0, 0) : UP).normalize();
      const b = new THREE.Vector3().crossVectors(d, a).normalize();
      for (let k = 0; k < rs; k++) {
        const ang = (k / rs) * Math.PI * 2;
        const n = a.clone().multiplyScalar(Math.cos(ang)).addScaledVector(b, Math.sin(ang));
        const shade = 0.8 + 0.2 * Math.max(0, n.y);
        bark.vert(p.clone().addScaledVector(n, st.radius[i]), n, barkC.clone().multiplyScalar(shade), k / rs, i, Math.max(0, p.y) ** 2);
      }
    }
    for (let i = 0; i < st.pts.length - 1; i++) {
      for (let k = 0; k < rs; k++) {
        const a = ring0 + i * rs + k;
        const b = ring0 + i * rs + ((k + 1) % rs);
        const c = a + rs;
        const d = b + rs;
        // 外向きが表（逆だと外側の面が描かれず、幹の内側が見えた）。
        bark.idx.push(a, b, c, b, d, c);
      }
    }
  }

  // 葉の房を置く場所: 最後の段の枝（と、その 1 つ上の段の先の方）。
  const tips = stems.filter((s) => s.level >= Math.max(1, Math.min(v.levels, sp.levels.length)) - (sp.leaf === 'needle' ? 1 : 0));
  // 幹の先端（上 40% の中心線）にも葉を付ける（杉・ポプラなど幹が頂上まで通る木で、幹の先が葉の上に串のように突き出た）。
  const crownTop: Stem = { ...trunk, pts: trunk.pts.slice(Math.floor(trunk.pts.length * 0.6)), length: trunk.length * 0.4 };
  const spots: { p: THREE.Vector3; d: THREE.Vector3 }[] = [];
  for (const st of [...tips, crownTop]) {
    // 房の数 = 枝の長さ（木の高さ 1 に対して）× 密度 × 作りの倍率。1 本の木で数百〜千ほど。
    const k = Math.max(1, st.length * sp.leafDensity * 16 * v.leafCount * (sp.leaf === 'needle' ? 1.6 : 1));
    const n = Math.floor(k) + (rng() < k - Math.floor(k) ? 1 : 0);
    for (let c = 0; c < n; c++) {
      const t = sp.leaf === 'pad' ? R(0.65, 1) : R(0.25, 1);
      const fi = t * (st.pts.length - 1);
      const i0 = Math.min(st.pts.length - 2, Math.floor(fi));
      const p = st.pts[i0].clone().lerp(st.pts[i0 + 1], fi - i0);
      const d = st.pts[i0 + 1].clone().sub(st.pts[i0]).normalize();
      spots.push({ p, d });
    }
  }
  // 樹冠の中心と大きさ。
  const center = new THREE.Vector3();
  for (const s of spots) center.add(s.p);
  center.divideScalar(Math.max(1, spots.length));
  let crownR = 0.05;
  for (const s of spots) crownR = Math.max(crownR, Math.hypot(s.p.x - center.x, (s.p.y - center.y) * 0.8, s.p.z - center.z));
  let minY = Infinity, maxY = -Infinity;
  for (const s of spots) { minY = Math.min(minY, s.p.y); maxY = Math.max(maxY, s.p.y); }

  const dark = srgb(sp.leafDark);
  const light = srgb(sp.leafLight);
  const leaves = new Mesh();
  const size = sp.leafSize * v.leafScale;
  let radius = 0;
  for (const s of spots) {
    const out = new THREE.Vector3(s.p.x - center.x, (s.p.y - center.y) * 0.8, s.p.z - center.z);
    const od = out.length() / crownR;
    if (v.shellOnly > 0 && od < v.shellOnly) continue;
    // 光の向きは樹冠全体の球から（背景画のように柔らかい陰影）と、房の向きを少し混ぜる。
    // 面の向きは上へ強く寄せる（樹冠の上の面はどこからでも日を受ける。外向きだけだと、横や下を向いた葉の層が
    // 日の反対側で真っ暗になり、上から見ると黒い木に見えた。平たい葉の層の黒松は特に）。
    const nrm = out.clone().normalize().lerp(UP, sp.leaf === 'pad' ? 0.8 : 0.5).normalize();
    const hgt = (s.p.y - minY) / Math.max(1e-3, maxY - minY);
    // 内側の葉を暗くしすぎない（island maker、2026-11-29: 近くの木が暗く見えた）。
    const k = 0.22 + 0.78 * THREE.MathUtils.clamp(hgt * 0.55 + od * 0.45 + R(-0.12, 0.12), 0, 1);
    const col = dark.clone().lerp(light, k * k * (3 - 2 * k));
    // 板の向き: 松は水平の層、杉は枝に沿って垂れる帯、広葉樹は外向きにばらす。
    let ax: THREE.Vector3;
    let ay: THREE.Vector3;
    let w = size * R(0.8, 1.2);
    let h = w;
    if (sp.leaf === 'pad') {
      ax = new THREE.Vector3(Math.cos(R(0, 6.28)), 0, Math.sin(R(0, 6.28)));
      ay = new THREE.Vector3().crossVectors(ax, UP).normalize().lerp(UP, 0.25).normalize();
      w *= 1.4;
      h *= 0.9;
    } else if (sp.leaf === 'needle') {
      ay = s.d.clone().setY(s.d.y - 0.35).normalize();
      ax = new THREE.Vector3().crossVectors(ay, out.lengthSq() > 0 ? out.clone().normalize() : UP).normalize();
      h *= 1.8;
    } else {
      const facing = out.clone().normalize().lerp(new THREE.Vector3(R(-1, 1), R(-1, 1), R(-1, 1)).normalize(), 0.6).normalize();
      ax = new THREE.Vector3().crossVectors(facing, UP).normalize();
      if (ax.lengthSq() < 1e-6) ax.set(1, 0, 0);
      ay = new THREE.Vector3().crossVectors(ax, facing).normalize();
      ax.applyAxisAngle(facing, R(0, 6.28));
      ay.applyAxisAngle(facing, R(0, 6.28));
    }
    const center2 = s.p.clone().addScaledVector(ay, sp.leaf === 'needle' ? h * 0.3 : 0);
    const corners = [[-0.5, -0.5], [0.5, -0.5], [0.5, 0.5], [-0.5, 0.5]];
    const ids = corners.map(([cx, cy]) => {
      const p = center2.clone().addScaledVector(ax, cx * w).addScaledVector(ay, cy * h);
      radius = Math.max(radius, Math.hypot(p.x, p.z));
      return leaves.vert(p, nrm, col, cx + 0.5, cy + 0.5, 1);
    });
    leaves.idx.push(ids[0], ids[1], ids[2], ids[0], ids[2], ids[3]);
  }

  // C: 樹冠の芯（暗い塊）。房の集まりごとに低ポリの球。
  let core: THREE.BufferGeometry | null = null;
  if (v.core) {
    const cm = new Mesh();
    const clusters = tips.filter((_, i) => i % Math.max(1, Math.round(tips.length / 16)) === 0);
    for (const st of clusters) {
      const p = st.pts[Math.floor(st.pts.length * 0.6)];
      // 芯は房の内側に隠れる大きさ（見えると緑の玉になる）。
      const rr = Math.max(0.04, st.length * 0.38) * (sp.leaf === 'pad' ? 1.1 : sp.leaf === 'needle' ? 0.7 : 1);
      const ico = new THREE.IcosahedronGeometry(1, 1);
      const P = ico.attributes.position;
      const base0 = cm.pos.length / 3;
      for (let i = 0; i < P.count; i++) {
        const q = new THREE.Vector3().fromBufferAttribute(P, i);
        const world = p.clone().add(new THREE.Vector3(q.x * rr, q.y * rr * (sp.leaf === 'pad' ? 0.45 : 0.85), q.z * rr));
        const out = world.clone().sub(center).normalize();
        cm.vert(world, out, dark.clone().lerp(light, 0.25), 0, 0, 1);
      }
      const ix = ico.index ? Array.from(ico.index.array) : Array.from({ length: P.count }, (_, i) => i);
      for (const i of ix) cm.idx.push(base0 + i);
    }
    core = cm.build();
  }
  return { bark: bark.build(), leaves: leaves.build(), core, radius: Math.max(radius, crownR) };
}

/**
 * 椰子（2026-11-30、利用者「シンプルすぎる」）。ほかの樹種と同じく高さ 1 の形で作り、同じ材質・揺れ・写真の板に載せる。
 *   - 幹: 少し傾いて弓なり、根元が太く、上へ細る。節の輪を色の濃淡で
 *   - 葉: 羽の葉 13〜16 本。軸は持ち上がってから垂れ、両側に小葉の帯（V 字に下へ折れる）。小葉の細かさは葉の絵（leafTexture の 'palm'）
 *   - 葉の付け根に実
 * 小葉の帯の uv は u が軸に沿って繰り返し（絵は横に継ぎ目なくつながる）、v が軸 0 → 小葉の先 1。
 */
export function generatePalm(sp: SpeciesSpec): TreeParts {
  const R = (() => {
    const r = mulberry32(sp.seed * 7919 + 13);
    return (a: number, b: number) => a + (b - a) * r();
  })();
  const bark = new Mesh();
  const leaves = new Mesh();
  const barkC = srgb(sp.bark);
  const dark = srgb(sp.leafDark);
  const light = srgb(sp.leafLight);

  // 幹（高さ 0..TOP）。傾きの向きと強さは種で振る。
  const TOP = 0.86;
  const leanA = R(0, Math.PI * 2);
  const lean = R(0.06, 0.12);
  const lx = Math.cos(leanA);
  const lz = Math.sin(leanA);
  const trunkAt = (t: number) => new THREE.Vector3(lx * lean * t ** 1.6, t * TOP, lz * lean * t ** 1.6);
  const RINGS = 26;
  const RS = 10;
  for (let i = 0; i <= RINGS; i++) {
    const t = i / RINGS;
    const p = trunkAt(t);
    const d = trunkAt(Math.min(1, t + 0.01)).sub(trunkAt(Math.max(0, t - 0.01))).normalize();
    const a = new THREE.Vector3().crossVectors(d, Math.abs(d.y) > 0.9 ? new THREE.Vector3(1, 0, 0) : UP).normalize();
    const b = new THREE.Vector3().crossVectors(d, a).normalize();
    // 根元が太く（指数で戻る）、上へ少し細る。
    // 太さは 2026-11-30 に 0.016 → 0.02（細すぎて気持ち悪い、と利用者）。
    const r = 0.02 * (1 + 0.7 * Math.exp(-t * 14)) * (1 - 0.25 * t);
    // 節の輪: 2 段ごとに少し暗く。
    const ring = i % 2 === 0 ? 0.82 : 1;
    for (let k = 0; k < RS; k++) {
      const ang = (k / RS) * Math.PI * 2;
      const n = a.clone().multiplyScalar(Math.cos(ang)).addScaledVector(b, Math.sin(ang));
      bark.vert(p.clone().addScaledVector(n, r), n, barkC.clone().multiplyScalar(ring * (0.85 + 0.15 * Math.max(0, n.y))), k / RS, t, Math.max(0, p.y) ** 2);
    }
  }
  for (let i = 0; i < RINGS; i++) {
    for (let k = 0; k < RS; k++) {
      const a = i * RS + k;
      const b = i * RS + ((k + 1) % RS);
      bark.idx.push(a, b, a + RS, b, b + RS, a + RS);
    }
  }
  const crown = trunkAt(1);

  // 実（葉の付け根）。
  const nutC = srgb(0x6b5a2e);
  for (let i = 0; i < 6; i++) {
    const a = (i / 6) * Math.PI * 2 + R(-0.3, 0.3);
    const c = crown.clone().add(new THREE.Vector3(Math.cos(a) * 0.022, -0.02 - R(0, 0.012), Math.sin(a) * 0.022));
    const ico = new THREE.IcosahedronGeometry(0.011, 0);
    const P = ico.attributes.position;
    const base = bark.pos.length / 3;
    for (let j = 0; j < P.count; j++) {
      const q = new THREE.Vector3().fromBufferAttribute(P, j);
      bark.vert(c.clone().add(q), q.clone().normalize(), nutC.clone().multiplyScalar(0.85 + 0.3 * R(0, 1)), 0, 0, 1);
    }
    for (let j = 0; j < P.count; j++) bark.idx.push(base + j);
  }

  // 羽の葉。
  const FRONDS = Math.round(R(13, 16.5));
  const SEG = 10;
  let radius = 0;
  for (let f = 0; f < FRONDS; f++) {
    const az = (f / FRONDS) * Math.PI * 2 + R(-0.15, 0.15);
    // 上の方の葉は立ち、下の方の葉は垂れる（付いた順に古くなる）。
    const age = (f % 3) / 2;
    const rise = R(0.35, 0.75) - age * 0.45;
    const L = R(0.36, 0.44);
    const droop = R(0.16, 0.26) + age * 0.12;
    const out = new THREE.Vector3(Math.cos(az), 0, Math.sin(az));
    const dir0 = out.clone().multiplyScalar(Math.cos(rise)).add(new THREE.Vector3(0, Math.sin(rise), 0));
    const at = (t: number) => crown.clone().addScaledVector(dir0, L * t).add(new THREE.Vector3(0, -droop * t * t, 0));
    const tone = dark.clone().lerp(light, R(0.2, 0.7));
    // 軸（細い筒、3 角）。
    const rb = bark.pos.length / 3;
    for (let i = 0; i <= SEG; i++) {
      const t = i / SEG;
      const p = at(t);
      const d = at(Math.min(1, t + 0.02)).sub(at(Math.max(0, t - 0.02))).normalize();
      const a = new THREE.Vector3().crossVectors(d, UP).normalize();
      const b = new THREE.Vector3().crossVectors(d, a).normalize();
      for (let k = 0; k < 3; k++) {
        const ang = (k / 3) * Math.PI * 2;
        const n = a.clone().multiplyScalar(Math.cos(ang)).addScaledVector(b, Math.sin(ang));
        bark.vert(p.clone().addScaledVector(n, 0.006 * (1 - t * 0.6)), n, tone.clone().multiplyScalar(0.75), 0, t, 1);
      }
    }
    for (let i = 0; i < SEG; i++) {
      for (let k = 0; k < 3; k++) {
        const a = rb + i * 3 + k;
        const b = rb + i * 3 + ((k + 1) % 3);
        bark.idx.push(a, b, a + 3, b, b + 3, a + 3);
      }
    }
    // 小葉の帯（左右）。
    for (const side of [-1, 1]) {
      const base = leaves.pos.length / 3;
      for (let i = 0; i <= SEG; i++) {
        const t = i / SEG;
        const p = at(t);
        const tan = at(Math.min(1, t + 0.02)).sub(at(Math.max(0, t - 0.02))).normalize();
        const s = new THREE.Vector3().crossVectors(tan, UP).normalize().multiplyScalar(side);
        // 小葉は横へ出て、V 字に下へ折れ、少し先へ流れる。先ほど垂れる。
        const fold = 0.35 + 0.35 * t;
        const leaflet = s.clone().multiplyScalar(Math.cos(fold)).add(new THREE.Vector3(0, -Math.sin(fold), 0)).addScaledVector(tan, 0.35).normalize();
        // 小葉の長さ: 付け根と先で短く、4 割の所で一番長い。
        // 長さは 2026-11-30 に 0.085 → 0.16（小さすぎた、と利用者）。
        const w = 0.16 * Math.sin(Math.PI * Math.min(1, t * 0.95 + 0.05)) ** 0.7;
        const e = p.clone().addScaledVector(leaflet, w);
        const nrm = new THREE.Vector3().crossVectors(tan, leaflet).multiplyScalar(side).normalize();
        if (nrm.y < 0) nrm.negate();
        nrm.lerp(UP, 0.5).normalize();
        // 小葉の絵（5 枚）を軸に沿って 2.6 回繰り返す（約 13 枚）。前は 7 枚 × 7 回で、1 枚が針のように細く小さく見えた。
        const u = t * 2.6;
        leaves.vert(p, nrm, tone.clone().multiplyScalar(0.8), u, 0, 1);
        leaves.vert(e, nrm, tone.clone().multiplyScalar(1.12), u, 1, 1);
        radius = Math.max(radius, Math.hypot(e.x, e.z));
      }
      for (let i = 0; i < SEG; i++) {
        const a = base + i * 2;
        leaves.idx.push(a, a + 2, a + 1, a + 1, a + 2, a + 3);
      }
    }
  }
  return { bark: bark.build(), leaves: leaves.build(), core: null, radius };
}

/** 葉の無い木の「葉」（三角形 1 枚を 1 点に潰したもの。InstancedMesh に空の形を渡さないため）。 */
export function emptyLeaves(): THREE.BufferGeometry {
  const m = new Mesh();
  const o = new THREE.Vector3(), n = new THREE.Vector3(0, 1, 0), c = new THREE.Color();
  m.vert(o, n, c, 0, 0, 0);
  m.vert(o, n, c, 0, 0, 0);
  m.vert(o, n, c, 0, 0, 0);
  m.idx.push(0, 1, 2);
  return m.build();
}

/**
 * サボテン（サワロ、strata #41）: 太い柱と、横へ出てから上へ曲がる腕 2〜3 本。縦の稜（うね）を色の濃淡で。
 * 高さ 1 の単位で作る（置くときに大きさを掛ける）。葉は無い。
 */
export function generateCactus(sp: SpeciesSpec): TreeParts {
  const r = mulberry32(sp.seed);
  const bark = new Mesh();
  const base = srgb(sp.bark);
  const RS = 10;
  const tube = (pts: THREE.Vector3[], rad: number) => {
    const ring0 = bark.pos.length / 3;
    for (let i = 0; i < pts.length; i++) {
      const p = pts[i];
      const d = (i < pts.length - 1 ? pts[i + 1].clone().sub(p) : p.clone().sub(pts[i - 1])).normalize();
      const a = new THREE.Vector3().crossVectors(d, Math.abs(d.y) > 0.9 ? new THREE.Vector3(1, 0, 0) : UP).normalize();
      const b = new THREE.Vector3().crossVectors(d, a).normalize();
      // 先は丸く細る
      const tip = i === pts.length - 1 ? 0.55 : 1;
      for (let k = 0; k < RS; k++) {
        const ang = (k / RS) * Math.PI * 2;
        const n = a.clone().multiplyScalar(Math.cos(ang)).addScaledVector(b, Math.sin(ang));
        const rib = k % 2 === 0 ? 1.06 : 0.94;
        bark.vert(p.clone().addScaledVector(n, rad * rib * tip), n, base.clone().multiplyScalar(k % 2 === 0 ? 1.05 : 0.8), k / RS, i, 0);
      }
    }
    for (let i = 0; i < pts.length - 1; i++)
      for (let k = 0; k < RS; k++) {
        const a = ring0 + i * RS + k, b = ring0 + i * RS + ((k + 1) % RS), c = a + RS, d = b + RS;
        bark.idx.push(a, b, c, b, d, c);
      }
  };
  const R0 = 0.07;
  const main: THREE.Vector3[] = [];
  for (let i = 0; i <= 8; i++) main.push(new THREE.Vector3(0, -0.02 + (i / 8) * 1.0, 0));
  tube(main, R0);
  const arms = 2 + (r() < 0.5 ? 1 : 0);
  for (let k = 0; k < arms; k++) {
    const ang = (k / arms) * Math.PI * 2 + r() * 1.2;
    const dx = Math.cos(ang), dz = Math.sin(ang);
    const y0 = 0.35 + r() * 0.3, out = 0.16 + r() * 0.08, up = 0.2 + r() * 0.25;
    const pts: THREE.Vector3[] = [];
    // 横へ出て、肘で曲がって上へ
    for (let i = 0; i <= 3; i++) pts.push(new THREE.Vector3(dx * out * (i / 3), y0 + 0.02 * i, dz * out * (i / 3)));
    for (let i = 1; i <= 4; i++) pts.push(new THREE.Vector3(dx * out, y0 + 0.06 + up * (i / 4), dz * out));
    tube(pts, R0 * 0.62);
  }
  return { bark: bark.build(), leaves: emptyLeaves(), core: null, radius: 0.3 };
}
