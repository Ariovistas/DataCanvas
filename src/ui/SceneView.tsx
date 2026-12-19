import { useRef, useState } from 'react';
import type { Item, Scene } from '../viz/scene';
import { invertX } from '../viz/scene';

interface Props {
  scene: Scene;
  /** current brush in data coordinates */
  brush?: [number, number] | null;
  onBrush?: (range: [number, number] | null) => void;
  /** click on a keyed mark (bar); `additive` when Shift/Ctrl/Cmd is held */
  onPick?: (key: string, additive: boolean) => void;
  className?: string;
}

function Mark({ i, onPick }: { i: Item; onPick?: Props['onPick'] }) {
  switch (i.t) {
    case 'rect':
      return (
        <rect
          x={i.x}
          y={i.y}
          width={Math.max(0, i.w)}
          height={Math.max(0, i.h)}
          fill={i.fill}
          fillOpacity={i.opacity}
          data-key={i.key}
          className={i.key !== undefined && onPick ? 'pickable' : undefined}
        >
          {i.label && <title>{i.label}</title>}
        </rect>
      );
    case 'line':
      return <line x1={i.x1} y1={i.y1} x2={i.x2} y2={i.y2} stroke={i.stroke} strokeWidth={i.width ?? 1} strokeDasharray={i.dash} />;
    case 'path':
      return <path d={i.d} fill={i.fill ?? 'none'} stroke={i.stroke ?? 'none'} strokeWidth={i.width} opacity={i.opacity} strokeLinejoin="round" />;
    case 'circle':
      return <circle cx={i.cx} cy={i.cy} r={i.r} fill={i.fill} fillOpacity={i.opacity} />;
    case 'text':
      return (
        <text x={i.x} y={i.y} fill={i.fill} fontSize={i.size ?? 11} textAnchor={i.anchor ?? 'start'} fontWeight={i.weight}>
          {i.text}
        </text>
      );
  }
}

/** Draws a scene as inline SVG, with an x-interval brush and clickable marks. */
export function SceneView({ scene, brush, onBrush, onPick, className }: Props) {
  const ref = useRef<SVGSVGElement>(null);
  const [drag, setDrag] = useState<[number, number] | null>(null);
  const { x0, x1, y0, y1, xDomain } = scene.plot;
  const toPx = (v: number) => x0 + ((v - xDomain[0]) / (xDomain[1] - xDomain[0] || 1)) * (x1 - x0);
  const local = (e: React.PointerEvent) => {
    const r = ref.current!.getBoundingClientRect();
    return ((e.clientX - r.left) / r.width) * scene.width;
  };
  const band = drag ?? (brush ? [toPx(brush[0]), toPx(brush[1])] : null);
  const interactive = !!(onBrush || onPick);
  return (
    <svg
      ref={ref}
      className={`scene ${className ?? ''}`}
      viewBox={`0 0 ${scene.width} ${scene.height}`}
      role="img"
      aria-label={`${scene.title}. ${scene.description}${onBrush ? ' Drag across the chart to select a range.' : ''}${onPick ? ' Click a bar to select it; hold Shift to add more.' : ''}`}
      style={{ touchAction: interactive ? 'none' : undefined }}
      onPointerDown={(e) => {
        if (!onBrush) return;
        const x = local(e);
        if (x < x0 - 4 || x > x1 + 4) return;
        (e.currentTarget as Element).setPointerCapture(e.pointerId);
        setDrag([x, x]);
      }}
      onPointerMove={(e) => drag && setDrag([drag[0], Math.max(x0, Math.min(x1, local(e)))])}
      onPointerUp={(e) => {
        const target = e.target as Element;
        const key = target.getAttribute?.('data-key');
        if (drag) {
          const [a, b] = [Math.min(...drag), Math.max(...drag)];
          setDrag(null);
          if (b - a >= 3) return onBrush!([invertX(scene, a), invertX(scene, b)]);
        }
        if (key !== null && key !== undefined && onPick) return onPick(key, e.shiftKey || e.metaKey || e.ctrlKey);
        if (onBrush && brush) onBrush(null);
      }}
    >
      <rect width="100%" height="100%" fill="transparent" />
      {scene.items.map((i, n) => (
        <Mark key={n} i={i} onPick={onPick} />
      ))}
      {band && (
        <rect className="brush" x={Math.min(band[0], band[1])} y={y1} width={Math.abs(band[1] - band[0])} height={y0 - y1} />
      )}
    </svg>
  );
}
