import { useEffect, useRef, useState } from 'react';
import type { PanelResult } from '../engine/dashboard-frame';
import { scatterScene, type SceneOptions } from '../viz/scene';
import { toClipSpace } from '../viz/precision';
import { SceneView } from './SceneView';

type ScatterResult = Extract<PanelResult, { kind: 'scatter' }>;

const VERT = `#version 300 es
in vec2 p; uniform vec4 box; uniform float size;
void main(){ gl_Position = vec4(box.x + (p.x + 1.0) * 0.5 * box.z, box.y + (p.y + 1.0) * 0.5 * box.w, 0.0, 1.0); gl_PointSize = size; }`;
const FRAG = `#version 300 es
precision mediump float; uniform vec4 color; out vec4 o;
void main(){ vec2 c = gl_PointCoord - 0.5; if (dot(c, c) > 0.25) discard; o = color; }`;

function rgba(hex: string, a: number): [number, number, number, number] {
  const n = (i: number) => parseInt(hex.slice(i, i + 2), 16) / 255;
  return [n(1) * a, n(3) * a, n(5) * a, a];
}

/**
 * Exact-mode scatter (C09): marks drawn by WebGL2 from float32 positions normalized in float64,
 * axes and brush drawn by the shared SVG scene on top. Falls back to the SVG marks when WebGL2
 * is unavailable or the context is lost, so the chart never goes blank.
 */
export function GlScatter({ result, options, brush, onBrush }: { result: ScatterResult; options: SceneOptions; brush: [number, number] | null; onBrush: (r: [number, number] | null) => void }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [mode, setMode] = useState<'webgl' | 'svg'>('webgl');
  const axes = scatterScene({ ...result, points: [] }, options);
  const full = scatterScene(result, options);
  const { x0, x1, y0, y1 } = axes.plot;

  useEffect(() => {
    if (mode !== 'webgl' || result.mode !== 'exact') return;
    const cv = canvas.current!;
    const gl = cv.getContext('webgl2', { premultipliedAlpha: true, antialias: true });
    if (!gl) return setMode('svg');
    const lost = (e: Event) => {
      e.preventDefault();
      setMode('svg');
    };
    cv.addEventListener('webglcontextlost', lost);
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    cv.width = axes.width * dpr;
    cv.height = axes.height * dpr;
    gl.viewport(0, 0, cv.width, cv.height);
    const sh = (type: number, src: string) => {
      const s = gl.createShader(type)!;
      gl.shaderSource(s, src);
      gl.compileShader(s);
      return s;
    };
    const prog = gl.createProgram()!;
    gl.attachShader(prog, sh(gl.VERTEX_SHADER, VERT));
    gl.attachShader(prog, sh(gl.FRAGMENT_SHADER, FRAG));
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) return setMode('svg');
    gl.useProgram(prog);
    const theme = options.theme!;
    const inside = brush ? result.points.filter((p) => p.x >= brush[0] && p.x <= brush[1]) : result.points;
    const outside = brush ? result.points.filter((p) => p.x < brush[0] || p.x > brush[1]) : [];
    // plot box in clip space
    const bx = (x0 / axes.width) * 2 - 1;
    const by = 1 - (y0 / axes.height) * 2;
    gl.uniform4f(gl.getUniformLocation(prog, 'box'), bx, by, ((x1 - x0) / axes.width) * 2, ((y0 - y1) / axes.height) * 2);
    const size = (result.points.length > 5000 ? 2.6 : result.points.length > 1000 ? 3.6 : 5.2) * dpr;
    gl.uniform1f(gl.getUniformLocation(prog, 'size'), size);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    const buf = gl.createBuffer();
    const loc = gl.getAttribLocation(prog, 'p');
    const draw = (pts: { x: number; y: number }[], color: [number, number, number, number]) => {
      if (!pts.length) return;
      gl.bindBuffer(gl.ARRAY_BUFFER, buf);
      gl.bufferData(gl.ARRAY_BUFFER, toClipSpace(pts, result.domain), gl.STATIC_DRAW);
      gl.enableVertexAttribArray(loc);
      gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
      gl.uniform4f(gl.getUniformLocation(prog, 'color'), ...color);
      gl.drawArrays(gl.POINTS, 0, pts.length);
    };
    draw(outside, rgba(theme.context, 0.7));
    draw(inside, rgba(theme.accent, 0.6));
    return () => {
      cv.removeEventListener('webglcontextlost', lost);
      gl.deleteBuffer(buf);
      gl.deleteProgram(prog);
    };
  });

  if (result.mode === 'binned' || mode === 'svg') {
    return (
      <div className="glwrap">
        <SceneView scene={full} brush={brush} onBrush={onBrush} />
        <span className="renderer">{result.mode === 'binned' ? 'binned' : 'SVG fallback'}</span>
      </div>
    );
  }
  return (
    <div className="glwrap">
      <canvas ref={canvas} className="gl" style={{ aspectRatio: `${axes.width} / ${axes.height}` }} aria-hidden="true" />
      <SceneView scene={{ ...axes, description: full.description }} brush={brush} onBrush={onBrush} className="overlay" />
      <span className="renderer">WebGL2</span>
    </div>
  );
}
