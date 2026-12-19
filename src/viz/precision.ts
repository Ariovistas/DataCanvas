/**
 * GPU coordinates (C09). WebGL works in float32, which cannot hold a millisecond timestamp
 * (~1.7e12) or a large integer exactly. Positions are therefore normalized in float64 on the CPU
 * (value minus the domain start, divided by the span) and only the small result goes to float32.
 * The worst-case error then depends on the canvas size, not on the magnitude of the data.
 */
export function toClipSpace(points: { x: number; y: number }[], domain: { x: [number, number]; y: [number, number] }): Float32Array {
  const out = new Float32Array(points.length * 2);
  const [x0, x1] = domain.x;
  const [y0, y1] = domain.y;
  const sx = 2 / (x1 - x0 || 1);
  const sy = 2 / (y1 - y0 || 1);
  for (let i = 0; i < points.length; i++) {
    out[i * 2] = (points[i].x - x0) * sx - 1;
    out[i * 2 + 1] = (points[i].y - y0) * sy - 1;
  }
  return out;
}

/** Largest on-screen error, in pixels, from storing the clip-space positions as float32. */
export function maxPixelError(points: { x: number; y: number }[], domain: { x: [number, number]; y: [number, number] }, width: number, height: number): number {
  const f = toClipSpace(points, domain);
  let worst = 0;
  for (let i = 0; i < points.length; i++) {
    const ex = ((points[i].x - domain.x[0]) / (domain.x[1] - domain.x[0] || 1)) * 2 - 1;
    const ey = ((points[i].y - domain.y[0]) / (domain.y[1] - domain.y[0] || 1)) * 2 - 1;
    worst = Math.max(worst, (Math.abs(f[i * 2] - ex) * width) / 2, (Math.abs(f[i * 2 + 1] - ey) * height) / 2);
  }
  return worst;
}

/** What a naive upload (raw values as float32) would cost, for comparison in tests and docs. */
export function naivePixelError(points: { x: number; y: number }[], domain: { x: [number, number]; y: [number, number] }, width: number): number {
  let worst = 0;
  const span = domain.x[1] - domain.x[0] || 1;
  for (const p of points) worst = Math.max(worst, (Math.abs(Math.fround(p.x) - p.x) / span) * width);
  return worst;
}
