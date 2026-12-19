import { formatValue } from '../viz/scene';
import { useEffect, useRef, useState } from 'react';
import type { Engine } from '../engine/engine';
import type { Expr } from '../core/expr';
import type { OrderKey, View } from '../core/query';
import type { ColumnType, Value } from '../core/types';
import { valueToText } from '../core/values';

export interface TableColumn {
  id: string;
  label: string;
  type: ColumnType;
}

const ROW_H = 26;
const PAGE = 200;

/** Virtualized exact table: only the visible window is rendered; pages are fetched by LIMIT/OFFSET in a stable order. */
export function DataTable(props: { engine: Engine; view: View; filter: Expr | null; epoch: number; rowCount: number; columns: TableColumn[]; height?: number; onRowClick?: (row: Record<string, Value>) => void }) {
  const { engine, view, filter, epoch, rowCount, columns, onRowClick } = props;
  const VIEW_H = Math.max(80, props.height ?? 300);
  const [order, setOrder] = useState<OrderKey | null>(null);
  const [scroll, setScroll] = useState(0);
  const [pages, setPages] = useState<Map<number, Record<string, Value>[]>>(new Map());
  const key = useRef('');
  const keyNow = `${epoch}|${order?.id}|${order?.desc}|${columns.map((c) => c.id).join(',')}`;

  useEffect(() => {
    key.current = keyNow;
    setPages(new Map());
  }, [keyNow]);

  const first = Math.floor(scroll / ROW_H);
  const last = Math.min(rowCount, first + Math.ceil(VIEW_H / ROW_H) + 2);
  const needed = new Set<number>();
  for (let i = first; i < last; i++) needed.add(Math.floor(i / PAGE));

  useEffect(() => {
    for (const p of needed) {
      if (pages.has(p)) continue;
      const k = keyNow;
      engine
        .run(view, { kind: 'rows', filter, columns: columns.map((c) => c.id), orderBy: order ? [order] : [], limit: PAGE, offset: p * PAGE })
        .then((r) => {
          if (key.current !== k) return; // stale page from an older epoch or sort: drop it
          setPages((m) => new Map(m).set(p, r.rows));
        })
        .catch(() => undefined);
    }
  });

  const rows: { i: number; r: Record<string, Value> | undefined }[] = [];
  for (let i = first; i < last; i++) rows.push({ i, r: pages.get(Math.floor(i / PAGE))?.[i % PAGE] });

  return (
    <div className="table" role="table" aria-rowcount={rowCount}>
      <div className="thead" role="row">
        <span className="rid" role="columnheader">row</span>
        {columns.map((c) => (
          <button
            key={c.id}
            role="columnheader"
            aria-sort={order?.id === c.id ? (order.desc ? 'descending' : 'ascending') : 'none'}
            onClick={() => setOrder(order?.id === c.id ? (order.desc ? null : { id: c.id, desc: true }) : { id: c.id })}
          >
            {c.label} {order?.id === c.id ? (order.desc ? '▼' : '▲') : ''}
          </button>
        ))}
      </div>
      <div className="tbody" style={{ height: VIEW_H }} onScroll={(e) => setScroll((e.target as HTMLElement).scrollTop)}>
        <div style={{ height: rowCount * ROW_H, position: 'relative' }}>
          {rows.map(({ i, r }) => (
            <div key={i} className={`tr${onRowClick && r ? ' clickable' : ''}`} role="row" style={{ top: i * ROW_H, height: ROW_H }} onClick={() => r && onRowClick?.(r)}>
              <span className="rid">{r ? String(r.__row_id) : '…'}</span>
              {columns.map((c) => (
                <span key={c.id} className={r && r[c.id] === null ? 'null' : c.type === 'text' ? '' : 'num'}>
                  {r ? (r[c.id] === null ? 'null' : show(r[c.id], c.type)) : ''}
                </span>
              ))}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

/** Exact text for numbers and strings; dates and timestamps read better without the ISO T and seconds. */
function show(v: Value, type: ColumnType): string {
  if ((type === 'timestamp' || type === 'date') && typeof v === 'number') return formatValue(v, type);
  return valueToText(v, type);
}
