import { useState } from 'react';
import type { ImportProposal } from '../core/dataset';
import type { ColumnType, ImportOptions } from '../core/types';

const TYPES: ColumnType[] = ['boolean', 'int64', 'float64', 'date', 'timestamp', 'text'];

/** Shows the proposed schema. Nothing is published until the user accepts. */
export function ImportPanel(props: {
  proposal: ImportProposal;
  onAccept: (overrides: Record<string, ColumnType>) => void;
  onCancel: () => void;
  onOptions?: (o: ImportOptions) => void;
}) {
  const { proposal } = props;
  const [overrides, setOverrides] = useState<Record<string, ColumnType>>({});
  return (
    <section className="panel import" aria-label="Confirm import">
      <h2>Check the schema for {proposal.sourceName}</h2>
      <p className="muted">
        {proposal.rowCount.toLocaleString()} rows · {proposal.sourceBytes.toLocaleString()} bytes · SHA-256 {proposal.sourceSha256.slice(0, 16)}… ·
        delimiter "{proposal.options.delimiter}" · empty cells are {proposal.options.emptyIsNull ? 'NULL' : 'empty text'}. The file stays on this computer.
      </p>
      {props.onOptions && (
        <div className="row wrap small">
          <label>
            Delimiter{' '}
            <select value={proposal.options.delimiter} onChange={(e) => props.onOptions!({ ...proposal.options, delimiter: e.target.value })}>
              <option value=",">comma</option>
              <option value=";">semicolon</option>
              <option value={'\t'}>tab</option>
              <option value="|">pipe</option>
            </select>
          </label>
          <label>
            Bad rows{' '}
            <select value={proposal.options.badRows ?? 'reject'} onChange={(e) => props.onOptions!({ ...proposal.options, badRows: e.target.value as 'reject' | 'quarantine' })}>
              <option value="reject">stop the import</option>
              <option value="quarantine">set aside and continue</option>
            </select>
          </label>
          {proposal.widthProblems > 0 && <span className="warn">{proposal.widthProblems} row(s) have the wrong number of cells and will be set aside.</span>}
        </div>
      )}
      <table className="schema">
        <thead>
          <tr>
            <th>Column</th>
            <th>Unit</th>
            <th>Type</th>
            <th>Nulls</th>
            <th>Sample</th>
          </tr>
        </thead>
        <tbody>
          {proposal.columns.map((c) => (
            <tr key={c.id}>
              <td>{c.label}</td>
              <td>{c.unit ?? ''}</td>
              <td>
                <select
                  aria-label={`Type for ${c.label}`}
                  value={overrides[c.id] ?? c.proposedType}
                  onChange={(e) => setOverrides({ ...overrides, [c.id]: e.target.value as ColumnType })}
                >
                  {TYPES.map((t) => (
                    <option key={t} value={t}>
                      {t}
                      {t === c.proposedType ? ' (detected)' : ''}
                    </option>
                  ))}
                </select>
              </td>
              <td>{c.nullCount}</td>
              <td className="muted">{c.sample.join(', ')}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="row">
        <button className="primary" onClick={() => props.onAccept(overrides)}>
          Accept and import
        </button>
        <button onClick={props.onCancel}>Cancel</button>
      </div>
    </section>
  );
}
