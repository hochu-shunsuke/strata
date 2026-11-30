import type { FlyControls } from '../view/controls.ts';

/**
 * 指の操作（island-maker の ui/touch.ts の考え方を、strata の簡単な操作に合わせて書き直したもの）。
 * スティックは左下に常に出し、そこで始めた指だけが移動。それ以外の場所はどこでも視点（view/controls.ts のドラッグ）。
 * 真上・真横から約 12° 以内に倒したら、その向きに揃える（親指で前へ倒すと斜めになり、まっすぐ進めなかった）。
 * 外周（72% より外）まで倒すとダッシュ。
 */
const RADIUS = 58;
const DEAD = 7;
const BOOST_FROM = 0.72;
const AXIS_SNAP = 0.21;

export function attachStick(el: HTMLElement, knob: HTMLElement, controls: FlyControls): void {
  let id: number | null = null;
  let cx = 0, cy = 0;
  const reset = () => {
    id = null;
    controls.stick.x = controls.stick.y = 0;
    controls.stick.boost = false;
    knob.style.transform = 'translate(-50%, -50%)';
  };
  el.addEventListener('pointerdown', (e) => {
    e.stopPropagation();
    const r = el.getBoundingClientRect();
    cx = r.left + r.width / 2;
    cy = r.top + r.height / 2;
    id = e.pointerId;
    el.setPointerCapture(e.pointerId);
    move(e);
  });
  const move = (e: PointerEvent) => {
    if (e.pointerId !== id) return;
    let dx = e.clientX - cx, dy = e.clientY - cy;
    const len = Math.hypot(dx, dy);
    if (len < DEAD) {
      controls.stick.x = controls.stick.y = 0;
      controls.stick.boost = false;
      knob.style.transform = 'translate(-50%, -50%)';
      return;
    }
    // 真上・真横へ揃える
    let a = Math.atan2(dy, dx);
    const q = Math.round(a / (Math.PI / 2)) * (Math.PI / 2);
    if (Math.abs(a - q) < AXIS_SNAP) a = q;
    const m = Math.min(1, len / RADIUS);
    dx = Math.cos(a) * m;
    dy = Math.sin(a) * m;
    controls.stick.x = dx;
    controls.stick.y = -dy;
    controls.stick.boost = m > BOOST_FROM;
    knob.style.transform = `translate(calc(-50% + ${dx * RADIUS}px), calc(-50% + ${dy * RADIUS}px))`;
  };
  el.addEventListener('pointermove', move);
  el.addEventListener('pointerup', reset);
  el.addEventListener('pointercancel', reset);
}
