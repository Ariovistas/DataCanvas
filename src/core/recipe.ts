/**
 * Replays a workspace recipe from raw bytes: import the base table, apply each lookup join,
 * then define the formula columns. The result must reproduce the recorded revision ids exactly,
 * otherwise the workspace is refused instead of silently showing different numbers.
 */
import { commitImport, proposeImport } from './dataset';
import { defineDerived, type DerivedColumn } from './expr';
import { lookupJoin, type JoinReport } from './transforms';
import { DataCanvasError, type LoadedDataset } from './types';
import type { WorkspaceSpec } from './workspace';

export interface Rebuilt {
  base: LoadedDataset;
  dataset: LoadedDataset;
  derived: DerivedColumn[];
  joins: JoinReport[];
}

export async function rebuildFromSpec(spec: WorkspaceSpec, source: Uint8Array, lookupSources: Uint8Array[] = []): Promise<Rebuilt> {
  const d = spec.dataset;
  const proposal = await proposeImport(source, d.sourceName, d.importOptions);
  const base = await commitImport(source, proposal, d.typeOverrides);
  if (base.revision.revisionId !== d.revisionId) {
    throw new DataCanvasError('recipe.mismatch', `Re-importing ${d.sourceName} gave revision ${base.revision.revisionId}, expected ${d.revisionId}`);
  }
  let dataset = base;
  const joins: JoinReport[] = [];
  const lookups = spec.lookups ?? [];
  if (lookupSources.length !== lookups.length) throw new DataCanvasError('recipe.sources', `Expected ${lookups.length} lookup file(s), got ${lookupSources.length}`);
  for (const [i, l] of lookups.entries()) {
    const lp = await proposeImport(lookupSources[i], l.sourceName, l.importOptions);
    if (lp.sourceSha256 !== l.sourceSha256) throw new DataCanvasError('recipe.digest', `${l.sourceName} does not match its recorded digest`);
    const lookup = await commitImport(lookupSources[i], lp, l.typeOverrides);
    const r = await lookupJoin(dataset, lookup, l.join);
    dataset = r.dataset;
    joins.push(r.report);
  }
  const want = spec.resultRevisionId ?? d.revisionId;
  if (dataset.revision.revisionId !== want) {
    throw new DataCanvasError('recipe.mismatch', `Replaying the recipe gave revision ${dataset.revision.revisionId}, expected ${want}`);
  }
  const derived: DerivedColumn[] = [];
  for (const x of spec.derived) {
    const def = defineDerived(x.name, x.source, dataset.revision.columns, derived);
    if (def.id !== x.id) throw new DataCanvasError('recipe.mismatch', `Formula "${x.name}" got id ${def.id}, expected ${x.id}`);
    derived.push(def);
  }
  return { base, dataset, derived, joins };
}
