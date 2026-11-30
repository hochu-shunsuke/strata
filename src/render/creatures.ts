import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { clone as cloneSkinned } from 'three/examples/jsm/utils/SkeletonUtils.js';
import { mulberry32 } from '../gen/rng.ts';
import type { SoundTerrain as Terrain } from '../audio/terrainAdapter.ts';

/**
 * 島の生き物（issue #14、2026-11-30）。実験ページ /creatures.html で利用者が選んだもの:
 *   鹿の家族（母鹿・子鹿・ときどき牡鹿）、野生の馬（茶・白）、ときどき驢馬、狐、蝶。
 * 形と動きは Quaternius の CC0 モデル（public/creatures/、使う動きだけに削ったもの。元は lab-assets/creatures/SOURCES.md）。
 * 大きさは実物大（目の高さを人と同じ 1.7m にしたので、2026-11-30）。
 *
 * 置き方: 島ができたら、島の中を数百点引いて土地を見る。鹿は森の縁（草があって少し木がある）、馬は開けた草原、
 * 狐は森の縁。群れの居場所（home）を島の合言葉から決める（同じ島なら同じ所にいる）。
 * 振る舞い: 居場所のまわりで草を食む・立ち止まる・少し歩くを繰り返す。人が近づくと顔を上げて見る（警戒）、
 * もっと近づくか走って向かってくると、群れごと駆けて離れ、行った先を新しい居場所にする。
 * 狐は夕方から朝まで（出入りは人から 120m 以上離れているときだけ。目の前で消えない）。
 * 見えない遠く（500m より先）は描かず、動きを計算するのは 250m 以内だけ。
 * 表示だけのものなので決定性の決まりの外（群れの居場所の初めの値だけ合言葉から）。
 *
 * strata（2026-12-01）: 無限の世界なので島全体を一度に調べられない。2km の区画ごとに調べて群れを置き（区画の乱数は
 * シードと区画番号から）、カメラの周り 3×3 区画だけを持つ（updateCells）。地形への問い合わせは audio/terrainAdapter.ts。
 */
const CELL = 2000;

interface Kind {
  file: string;
  /** 実物の、立ったときの頭（角）の先までの高さ（m）。 */
  height: number;
  idle: string[];
  /** 歩く・駆ける速さ（m/s）。 */
  walkSpeed: number;
  runSpeed: number;
  /** 人がこの距離に来ると顔を上げて見る（m）。 */
  alert: number;
  /** 歩いて近づかれたとき駆けて離れる距離（m）。0 なら歩きでは逃げない（馬・驢馬）。 */
  flee: number;
  /** 走って・飛んで向かってこられたとき駆けて離れる距離（m）。 */
  fleeRun: number;
  /** これより近いと、歩いて少し場所を空ける（m）。 */
  space: number;
}

const IDLE = ['Idle', 'Idle_2', 'Idle_Headlow', 'Eating', 'Eating'];
const KINDS: Record<string, Kind> = {
  // 逃げ方（2026-11-30、利用者「馬の集団に近づいても近づいても逃げられ続ける、悲しい」）: 歩いて近づくだけなら、
  // 馬と驢馬は逃げずに見るだけ（そばまで来たら歩いて場所を空ける）。鹿と狐は近くで逃げる。走って向かうと皆逃げる。
  deer: { file: 'deer', height: 1.6, idle: IDLE, walkSpeed: 1.1, runSpeed: 9, alert: 30, flee: 9, fleeRun: 25, space: 4 },
  fawn: { file: 'deer', height: 0.95, idle: IDLE, walkSpeed: 1.1, runSpeed: 8.5, alert: 30, flee: 9, fleeRun: 25, space: 3 },
  stag: { file: 'stag', height: 2.1, idle: IDLE, walkSpeed: 1.0, runSpeed: 9, alert: 35, flee: 12, fleeRun: 28, space: 5 },
  horse: { file: 'horse', height: 2.2, idle: IDLE, walkSpeed: 1.3, runSpeed: 10, alert: 22, flee: 0, fleeRun: 20, space: 4 },
  horse_white: { file: 'horse_white', height: 2.2, idle: IDLE, walkSpeed: 1.3, runSpeed: 10, alert: 22, flee: 0, fleeRun: 20, space: 4 },
  donkey: { file: 'donkey', height: 1.6, idle: IDLE, walkSpeed: 1.0, runSpeed: 7, alert: 18, flee: 0, fleeRun: 15, space: 3 },
  fox: { file: 'fox', height: 0.5, idle: ['Idle', 'Idle_2', 'Idle_2_HeadLow', 'Eating'], walkSpeed: 1.4, runSpeed: 8, alert: 35, flee: 15, fleeRun: 30, space: 6 },
};

/** 描く・動かす距離（m）。 */
const DRAW_DIST = 500;
const ANIMATE_DIST = 250;
/** 狐が出入りしてよい、人からの距離（m）。 */
const FOX_SWAP_DIST = 120;

interface Model {
  scene: THREE.Object3D;
  clips: THREE.AnimationClip[];
  size: number;
}

interface Member {
  kind: Kind;
  obj: THREE.Object3D;
  mixer: THREE.AnimationMixer;
  clips: THREE.AnimationClip[];
  action: THREE.AnimationAction | null;
  /** 群れの居場所からのずれ（群れで動くとき、この並びのまま）。 */
  offset: THREE.Vector2;
  goal: THREE.Vector2 | null;
  speed: number;
  until: number;
}

interface Herd {
  type: 'deer' | 'horse' | 'donkey' | 'fox';
  home: THREE.Vector2;
  /** 歩き回る広さ（m）。 */
  range: number;
  members: Member[];
  fleeing: boolean;
  fleeUntil: number;
  /** 狐: 今出ているか。 */
  out: boolean;
  /** 慣れ 0..1。近くで静かにしていると上がり、警戒を解いて食みはじめ、逃げる距離も縮む。離れると下がる。 */
  trust: number;
  /** 置いた区画（strata） */
  cell: string;
}

export interface CreatureContext {
  x: number;
  z: number;
  /** 人の速さ（m/s）と飛んでいるか。走って向かってくると早めに逃げる。 */
  speed: number;
  flying: boolean;
  hour: number;
  /** 蝶が出られる天気か（晴れ・もやで、風が強くない）。 */
  calm: boolean;
}

export class Creatures {
  private readonly loader = new GLTFLoader();
  private readonly models = new Map<string, Promise<Model>>();
  private readonly group = new THREE.Group();
  private herds: Herd[] = [];
  private terrain: Terrain | null = null;
  private heightAt: (x: number, z: number) => number = () => 0;
  private t = 0;
  private rand: () => number = Math.random;
  /** 島ごとの番号（作り直しの途中で前の島の群れが混ざらないように）。 */
  private version = 0;
  private readonly butterflies = new Butterflies();

  constructor(scene: THREE.Scene) {
    scene.add(this.group);
    scene.add(this.butterflies.group);
  }

  private model(file: string): Promise<Model> {
    if (!this.models.has(file)) {
      this.models.set(
        file,
        this.loader.loadAsync(`${import.meta.env.BASE_URL}creatures/${file}.glb`).then((g) => {
          const box = new THREE.Box3().setFromObject(g.scene);
          return { scene: g.scene, clips: g.animations, size: box.max.y - box.min.y };
        }),
      );
    }
    return this.models.get(file)!;
  }

  private active = false;
  private seed = 0;
  private readonly cells = new Set<string>();

  /** 初めて入ったときに呼ぶ（それまでは居場所探しもモデルの読み込みもしない）。 */
  activate(): void {
    this.active = true;
  }

  /** 世界（地形と、地面の高さの関数と、シード）。 */
  setWorld(terrain: Terrain, heightAt: (x: number, z: number) => number, seed: number): void {
    this.version++;
    this.terrain = terrain;
    this.heightAt = heightAt;
    this.seed = seed;
    this.butterflies.setTerrain(terrain, heightAt);
    for (const h of this.herds) for (const m of h.members) m.obj.removeFromParent();
    this.herds = [];
    this.cells.clear();
  }

  /** カメラの周り 3×3 区画の群れを持つ。新しい区画は 1 コマに 1 つだけ調べる（画面を止めない）。 */
  updateCells(x: number, z: number): void {
    if (!this.active || !this.terrain) return;
    const ci = Math.floor(x / CELL), cj = Math.floor(z / CELL);
    const want = new Set<string>();
    for (let dj = -1; dj <= 1; dj++) for (let di = -1; di <= 1; di++) want.add(`${ci + di},${cj + dj}`);
    for (const k of [...this.cells]) {
      if (want.has(k)) continue;
      this.cells.delete(k);
      for (const h of this.herds) if (h.cell === k) for (const m of h.members) m.obj.removeFromParent();
      this.herds = this.herds.filter((h) => h.cell !== k);
    }
    for (const k of want) {
      if (this.cells.has(k)) continue;
      this.cells.add(k);
      const [i, j] = k.split(',').map(Number);
      this.populate(i, j, k);
      return;
    }
  }

  private populate(i: number, j: number, cell: string): void {
    this.rand = mulberry32((this.seed ^ 0xc0ffee ^ Math.imul(i, 0x27d4eb2d) ^ Math.imul(j, 0x165667b1)) >>> 0 || 1);
    const spots = this.survey(i * CELL, j * CELL);
    const taken: THREE.Vector2[] = [];
    const pick = (list: Spot[], n: number, sep: number): THREE.Vector2[] => {
      const out: THREE.Vector2[] = [];
      for (const s of list) {
        if (out.length >= n) break;
        if (taken.some((p) => p.distanceTo(s.p) < sep)) continue;
        out.push(s.p);
        taken.push(s.p);
      }
      return out;
    };
    const byScore = (key: 'deer' | 'horse' | 'fox') => spots.filter((s) => s[key] > 0).sort((a, b) => b[key] - a[key]);
    const version = this.version;
    for (const p of pick(byScore('horse'), 1, 400)) {
      const n = 3 + Math.floor(this.rand() * 3);
      const kinds = Array.from({ length: n }, () => (this.rand() < 0.3 ? 'horse_white' : 'horse'));
      void this.addHerd('horse', p, 30, kinds, version, cell);
    }
    if (this.rand() < 0.3) for (const p of pick(byScore('horse'), 1, 300)) void this.addHerd('donkey', p, 18, ['donkey', 'donkey'], version, cell);
    for (const p of pick(byScore('deer'), 2, 250)) {
      const kinds = ['deer'];
      const r = this.rand();
      if (r > 0.2) kinds.push('fawn');
      if (r > 0.65) kinds.push('fawn');
      if (this.rand() < 0.25) kinds.push('stag');
      void this.addHerd('deer', p, 18, kinds, version, cell);
    }
    for (const p of pick(byScore('fox'), 1, 300)) void this.addHerd('fox', p, 25, ['fox'], version, cell);
  }

  /** 区画の中を引いて、生き物ごとに住みやすさを点にする。 */
  private survey(x0: number, z0: number): Spot[] {
    const terrain = this.terrain!;
    const out: Spot[] = [];
    for (let i = 0; i < 160; i++) {
      const x = x0 + this.rand() * CELL;
      const z = z0 + this.rand() * CELL;
      const h = terrain.heightAt(x, z);
      if (!this.walkable(x, z, h)) continue;
      const c = terrain.coverAt(x, z, h, terrain.temperatureAt(x, z, h), terrain.moistureAt(x, z));
      const slope = this.slope(x, z, h);
      const low = h < 350 ? 1 : 0;
      const flat = Math.max(0, 1 - slope / 0.35);
      // 鹿: 草があり、木が少しある（森の縁）。
      const edge = c.canopy > 0.04 && c.canopy < 0.5 ? 1 - Math.abs(c.canopy - 0.22) / 0.3 : 0;
      const deer = low * flat * edge * (0.3 + c.grass);
      // 馬: 開けた草原、平ら、低い所。
      const horse = (h < 250 ? 1 : 0) * Math.max(0, 1 - slope / 0.2) * (c.canopy < 0.03 ? 1 : 0) * c.grass * (c.sand > 0.3 ? 0 : 1);
      // 狐: 森の縁から林の中。
      const fox = low * flat * (c.canopy > 0.1 && c.canopy < 0.65 ? 1 : 0) * (0.5 + c.grass);
      out.push({ p: new THREE.Vector2(x, z), deer, horse, fox });
    }
    return out;
  }

  private walkable(x: number, z: number, h = this.terrain!.heightAt(x, z)): boolean {
    return h > 1.5 && !Number.isFinite(this.terrain!.waterLevelAt(x, z));
  }

  private slope(x: number, z: number, h: number): number {
    const t = this.terrain!;
    return Math.max(Math.abs(t.heightAt(x + 8, z) - h), Math.abs(t.heightAt(x, z + 8) - h)) / 8;
  }

  private async addHerd(type: Herd['type'], home: THREE.Vector2, range: number, kinds: string[], version: number, cell: string): Promise<void> {
    const herd: Herd = { type, home: home.clone(), range, members: [], fleeing: false, fleeUntil: 0, out: type !== 'fox', trust: 0, cell };
    this.herds.push(herd);
    for (let i = 0; i < kinds.length; i++) {
      const kind = KINDS[kinds[i]];
      const model = await this.model(kind.file);
      if (version !== this.version) return;
      const obj = cloneSkinned(model.scene);
      obj.scale.setScalar(kind.height / model.size);
      obj.traverse((o) => {
        if ((o as THREE.Mesh).isMesh) o.frustumCulled = false;
      });
      // 子は母のそば、ほかは群れの中に散らばる。
      const a = this.rand() * Math.PI * 2;
      const r = kinds[i] === 'fawn' ? 1.5 + this.rand() * 1.5 : i === 0 ? 0 : 3 + this.rand() * range * 0.3;
      const m: Member = {
        kind,
        obj,
        mixer: new THREE.AnimationMixer(obj),
        clips: model.clips,
        action: null,
        offset: new THREE.Vector2(Math.cos(a) * r, Math.sin(a) * r),
        goal: null,
        speed: kind.walkSpeed,
        until: this.rand() * 5,
      };
      const p = home.clone().add(m.offset);
      obj.position.set(p.x, this.heightAt(p.x, p.y), p.y);
      obj.rotation.y = this.rand() * Math.PI * 2;
      obj.visible = false;
      this.play(m, kind.idle[Math.floor(this.rand() * kind.idle.length)]);
      // 動きの始まりをずらす（群れが揃って同じ動きをしない）。
      m.mixer.update(this.rand() * 4);
      herd.members.push(m);
      this.group.add(obj);
    }
  }

  private play(m: Member, name: string, fade = 0.4): void {
    const clip = m.clips.find((c) => c.name === name);
    if (!clip) return;
    const next = m.mixer.clipAction(clip);
    if (m.action === next) return;
    next.reset().fadeIn(fade).play();
    m.action?.fadeOut(fade);
    m.action = next;
  }

  /** 空から見渡している間は描かない（小さすぎて見えず、動かす分だけ重い）。 */
  set visible(on: boolean) {
    this.group.visible = on;
    this.butterflies.group.visible = on;
  }

  update(dt: number, ctx: CreatureContext): void {
    if (!this.terrain) return;
    this.t += dt;
    const night = ctx.hour < 4.5 || ctx.hour > 20.5;
    const foxTime = ctx.hour >= 16.5 || ctx.hour < 8;
    for (const herd of this.herds) {
      const dx = herd.home.x - ctx.x;
      const dz = herd.home.y - ctx.z;
      const dist = Math.hypot(dx, dz);
      if (herd.type === 'fox' && herd.out !== foxTime && dist > FOX_SWAP_DIST) herd.out = foxTime;
      // 人との距離（群れのいちばん近い 1 頭で）。走って・飛んで向かってくると早めに逃げる。
      let near = Infinity;
      for (const m of herd.members) near = Math.min(near, Math.hypot(m.obj.position.x - ctx.x, m.obj.position.z - ctx.z));
      const kind = herd.members[0]?.kind;
      const rushing = ctx.flying || ctx.speed > 7;
      if (kind) {
        // 慣れ: 見える距離で静かにしていると 15 秒ほどで警戒を解く。離れると 1 分ほどで元に戻る。走って向かうと崩れる。
        if (rushing && near < kind.alert) herd.trust = 0;
        else if (near < kind.alert * 1.5) herd.trust = Math.min(1, herd.trust + dt / 15);
        else herd.trust = Math.max(0, herd.trust - dt / 60);
      }
      if (kind && herd.out && !herd.fleeing) {
        const fleeAt = rushing ? kind.fleeRun : kind.flee * (1 - 0.6 * herd.trust);
        if (near < fleeAt) this.flee(herd, ctx);
      }
      if (herd.fleeing && this.t > herd.fleeUntil) {
        herd.fleeing = false;
        for (const m of herd.members) {
          m.goal = null;
          m.until = 0;
        }
      }
      for (const m of herd.members) {
        const md = Math.hypot(m.obj.position.x - ctx.x, m.obj.position.z - ctx.z);
        m.obj.visible = herd.out && md < DRAW_DIST;
        if (!m.obj.visible) continue;
        this.step(herd, m, dt, md, ctx, night);
        if (md < ANIMATE_DIST) m.mixer.update(dt);
      }
    }
    this.butterflies.update(dt, ctx);
  }

  /** 群れごと、人から離れる向きへ 40〜70m 駆ける。行った先を新しい居場所にする。 */
  private flee(herd: Herd, ctx: CreatureContext): void {
    const away = new THREE.Vector2(herd.home.x - ctx.x, herd.home.y - ctx.z);
    if (away.lengthSq() < 1) away.set(1, 0);
    away.normalize();
    // 行けない所（水・崖）なら少しずつ向きを変えて探す。
    let target: THREE.Vector2 | null = null;
    for (let k = 0; k < 9 && !target; k++) {
      const ang = (k % 2 ? 1 : -1) * Math.ceil(k / 2) * 0.35;
      const dir = away.clone().rotateAround(new THREE.Vector2(), ang);
      const p = herd.home.clone().addScaledVector(dir, 40 + this.rand() * 30);
      const h = this.terrain!.heightAt(p.x, p.y);
      if (this.walkable(p.x, p.y, h) && this.slope(p.x, p.y, h) < 0.5) target = p;
    }
    if (!target) return;
    herd.home.copy(target);
    herd.fleeing = true;
    herd.fleeUntil = this.t + 9;
    for (const m of herd.members) {
      m.goal = target.clone().add(m.offset);
      m.speed = m.kind.runSpeed;
      this.play(m, 'Gallop', 0.2);
    }
  }

  private step(herd: Herd, m: Member, dt: number, md: number, ctx: CreatureContext, night: boolean): void {
    // 場所を空ける: すぐそばまで来られたら、人から離れる向きへ数 m 歩く（駆けない）。
    if (!herd.fleeing && md < m.kind.space && (!m.goal || m.speed > m.kind.walkSpeed)) {
      const ax = m.obj.position.x - ctx.x;
      const az = m.obj.position.z - ctx.z;
      const al = Math.hypot(ax, az) || 1;
      const g = new THREE.Vector2(m.obj.position.x + (ax / al) * 5, m.obj.position.z + (az / al) * 5);
      if (this.walkable(g.x, g.y)) {
        m.goal = g;
        m.speed = m.kind.walkSpeed * 1.4;
        this.play(m, 'Walk');
        m.until = this.t + 8;
      }
    }
    // 警戒: 人が近いと立ち止まって人の方を見る（逃げるほどではない距離）。慣れたら見るのをやめて、また食む。
    if (!herd.fleeing && !m.goal && md < m.kind.alert && herd.trust < 0.6) {
      m.goal = null;
      this.play(m, 'Idle');
      this.turnTo(m, ctx.x - m.obj.position.x, ctx.z - m.obj.position.z, dt, 1.5);
      m.until = this.t + 2;
      this.ground(m);
      return;
    }
    if (!herd.fleeing && this.t > m.until) {
      // 立ち止まって食む（夜は長く）か、居場所のまわりへ少し歩く。
      if (m.goal || this.rand() < (night ? 0.8 : 0.55)) {
        m.goal = null;
        this.play(m, m.kind.idle[Math.floor(this.rand() * m.kind.idle.length)]);
        m.until = this.t + (night ? 12 : 5) + this.rand() * 8;
      } else {
        const a = this.rand() * Math.PI * 2;
        const r = this.rand() * herd.range;
        const g = herd.home.clone().add(m.offset).add(new THREE.Vector2(Math.cos(a) * r * 0.5, Math.sin(a) * r * 0.5));
        const h = this.terrain!.heightAt(g.x, g.y);
        if (this.walkable(g.x, g.y, h) && this.slope(g.x, g.y, h) < 0.45) {
          m.goal = g;
          m.speed = m.kind.walkSpeed;
          this.play(m, 'Walk');
          m.until = this.t + 30;
        } else m.until = this.t + 2;
      }
    }
    if (m.goal) {
      const dx = m.goal.x - m.obj.position.x;
      const dz = m.goal.y - m.obj.position.z;
      const d = Math.hypot(dx, dz);
      if (d < 0.4) {
        m.goal = null;
        m.until = herd.fleeing ? this.t + 1 : 0;
        if (herd.fleeing) this.play(m, 'Idle');
      } else {
        const diff = this.turnTo(m, dx, dz, dt, herd.fleeing ? 4 : 2.5);
        const step = Math.min(d, m.speed * dt * Math.max(0, Math.cos(diff)));
        m.obj.position.x += Math.sin(m.obj.rotation.y) * step;
        m.obj.position.z += Math.cos(m.obj.rotation.y) * step;
      }
    }
    this.ground(m);
  }

  /** 向きをゆっくり変える（その場でくるっと回らない）。残りの角度を返す。 */
  private turnTo(m: Member, dx: number, dz: number, dt: number, rate: number): number {
    let diff = Math.atan2(dx, dz) - m.obj.rotation.y;
    diff = Math.atan2(Math.sin(diff), Math.cos(diff));
    m.obj.rotation.y += diff * Math.min(1, dt * rate);
    return diff;
  }

  private ground(m: Member): void {
    m.obj.position.y = this.heightAt(m.obj.position.x, m.obj.position.z);
  }
}

interface Spot {
  p: THREE.Vector2;
  deer: number;
  horse: number;
  fox: number;
}

/**
 * 蝶: 晴れた昼の草原で、人のまわりに少しだけ。人から 35〜50m 先に数匹ずつ出し（近くで急に現れない）、
 * 90m より離れたら消す。それぞれ出た所のまわり 3m ほどをひらひら飛ぶ。
 */
class Butterflies {
  readonly group = new THREE.Group();
  private readonly pool: Fly[] = [];
  private terrain: Terrain | null = null;
  private heightAt: (x: number, z: number) => number = () => 0;
  private t = 0;
  private cooldown = 0;

  constructor() {
    const colors = [0xfff6d8, 0xffd35a, 0xffa24a, 0xffffff, 0xcfe3ff];
    for (let i = 0; i < 10; i++) {
      const wing = new THREE.BufferGeometry();
      // 前翅と後翅を 1 枚の形で（実物より少し大きめ、6cm ほど。小さすぎて見えないので）。
      wing.setAttribute('position', new THREE.Float32BufferAttribute([0, 0, 0, 0.065, 0, 0.045, 0.058, 0, -0.026, 0, 0, 0, 0.058, 0, -0.026, 0.026, 0, -0.052], 3));
      wing.computeVertexNormals();
      const mat = new THREE.MeshLambertMaterial({ color: colors[i % colors.length], side: THREE.DoubleSide });
      const obj = new THREE.Group();
      const l = new THREE.Group();
      const r = new THREE.Group();
      l.add(new THREE.Mesh(wing, mat));
      const rm = new THREE.Mesh(wing, mat);
      rm.scale.x = -1;
      r.add(rm);
      obj.add(l, r);
      obj.visible = false;
      this.group.add(obj);
      this.pool.push({ obj, l, r, center: new THREE.Vector2(), phase: Math.random() * 100, on: false });
    }
  }

  setTerrain(terrain: Terrain, heightAt: (x: number, z: number) => number): void {
    this.terrain = terrain;
    this.heightAt = heightAt;
    for (const f of this.pool) {
      f.on = false;
      f.obj.visible = false;
    }
  }

  private meadow(x: number, z: number): boolean {
    const t = this.terrain!;
    const h = t.heightAt(x, z);
    if (h < 2 || h > 300 || Number.isFinite(t.waterLevelAt(x, z))) return false;
    const c = t.coverAt(x, z, h, t.temperatureAt(x, z, h), t.moistureAt(x, z));
    return c.grass > 0.35 && c.canopy < 0.25 && c.snow < 0.1 && c.sand < 0.3;
  }

  update(dt: number, ctx: CreatureContext): void {
    if (!this.terrain) return;
    this.t += dt;
    const season = ctx.hour > 8 && ctx.hour < 17.5 && ctx.calm && !ctx.flying;
    // 離れたもの・時間外のものを消す（遠くで消えるので目の前では消えない。時間外は少しずつ）。
    for (const f of this.pool) {
      if (!f.on) continue;
      const d = Math.hypot(f.center.x - ctx.x, f.center.y - ctx.z);
      if (d > 90 || (!season && d > 40)) {
        f.on = false;
        f.obj.visible = false;
      }
    }
    // 新しい群れ（3〜5 匹）を 35〜50m 先の草原に出す（数秒に 1 回まで）。
    this.cooldown -= dt;
    const free = this.pool.filter((f) => !f.on);
    if (season && this.cooldown <= 0 && free.length >= 3) {
      this.cooldown = 4;
      const a = Math.random() * Math.PI * 2;
      const r = 35 + Math.random() * 15;
      const cx = ctx.x + Math.cos(a) * r;
      const cz = ctx.z + Math.sin(a) * r;
      if (this.meadow(cx, cz)) {
        const n = Math.min(free.length, 3 + Math.floor(Math.random() * 3));
        for (let i = 0; i < n; i++) {
          const f = free[i];
          f.on = true;
          f.obj.visible = true;
          f.center.set(cx + (Math.random() - 0.5) * 6, cz + (Math.random() - 0.5) * 6);
        }
      }
    }
    for (const f of this.pool) {
      if (!f.on) continue;
      const p = this.t * 0.6 + f.phase;
      const x = f.center.x + Math.sin(p * 0.9) * 2.5 + Math.sin(p * 2.3) * 0.6;
      const z = f.center.y + Math.cos(p * 0.7) * 2.5 + Math.cos(p * 1.9) * 0.6;
      const y = this.heightAt(x, z) + 0.6 + 0.4 * Math.sin(p * 3.1) + 0.25 * Math.sin(p * 7.0);
      const dx = x - f.obj.position.x;
      const dz = z - f.obj.position.z;
      f.obj.position.set(x, y, z);
      if (Math.hypot(dx, dz) > 1e-4) f.obj.rotation.y = Math.atan2(dx, dz);
      const flap = Math.sin(this.t * 50 + f.phase) * 0.9 + 0.3;
      f.l.rotation.z = flap;
      f.r.rotation.z = -flap;
    }
  }
}

interface Fly {
  obj: THREE.Group;
  l: THREE.Group;
  r: THREE.Group;
  center: THREE.Vector2;
  phase: number;
  on: boolean;
}
