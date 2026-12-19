/**
 * Workspace revisions. A revision is an immutable manifest that points at content-addressed
 * source chunks. Commit = write + verify chunks, then advance the workspace pointer only if
 * it still points at the expected parent (optimistic concurrency; no last-write-wins).
 */
import { canonicalExpr, type DerivedColumn, type Expr } from './expr';
import { canonicalJson, sha256Hex } from './hash';
import { DataCanvasError, ENGINE_LOCK, type ColumnType, type DatasetRevision, type ImportOptions } from './types';
import type { FilterState } from './filters';
import { defaultDashboard, settle, type DashboardState, type PanelSpec } from './dashboard';
import type { LookupJoinSpec } from './transforms';

export interface ChartSpec {
  id: string;
  kind: 'scatter' | 'histogram';
  x: string;
  y?: string;
  bins?: number;
  title: string;
  filterGroup: 'main';
}

/** A lookup table joined onto the base dataset, recorded as a replayable recipe step. */
export interface LookupSource {
  sourceName: string;
  sourceSha256: string;
  importOptions: ImportOptions;
  typeOverrides: Record<string, ColumnType>;
  join: LookupJoinSpec;
}

export interface WorkspaceSpec {
  schemaVersion: 1 | 2;
  dataset: {
    sourceName: string;
    sourceSha256: string;
    schemaHash: string;
    /** Revision of the imported base table (before any lookup joins). */
    revisionId: string;
    importOptions: ImportOptions;
    typeOverrides: Record<string, ColumnType>;
  };
  /** v2: lookup joins applied in order, and the revision id the whole recipe must reproduce. */
  lookups?: LookupSource[];
  resultRevisionId?: string;
  derived: { id: string; name: string; source: string }[];
  filters: { globalSource: string; sources: FilterState['sources'] };
  /** v1 only: the fixed first-slice charts. v2 stores a dashboard instead. */
  charts?: ChartSpec[];
  dashboard?: DashboardState;
  tableColumns: string[];
  /** v2: free-text title and notes shown in reports and archives. */
  title?: string;
  notes?: string;
}

export const WORKSPACE_SCHEMA_VERSION = 2;

/**
 * Upgrade an older spec in memory. v1 had a fixed scatter + histogram; they become dashboard
 * panels. The stored v1 manifest is never rewritten (its digest stays valid).
 */
export function migrateSpec(spec: WorkspaceSpec): WorkspaceSpec {
  if (spec.schemaVersion === 2) return spec;
  if (spec.schemaVersion !== 1) throw new DataCanvasError('workspace.version', `Unsupported schema version ${String((spec as { schemaVersion: unknown }).schemaVersion)}`);
  const panels: PanelSpec[] = [];
  let next = 1;
  for (const c of spec.charts ?? []) {
    const id = `p${next++}`;
    if (c.kind === 'scatter') panels.push({ id, kind: 'scatter', title: c.title, x: c.x, y: c.y, layout: { x: 0, y: 0, w: 8, h: 4 } });
    else panels.push({ id, kind: 'histogram', title: c.title, field: c.x, bins: c.bins ?? 30, layout: { x: 8, y: 0, w: 4, h: 4 } });
  }
  panels.push({ id: `p${next++}`, kind: 'table', title: 'Rows', layout: { x: 0, y: 4, w: 12, h: 4 } });
  // Selections were keyed by the fixed chart ids; keep them under the matching panel ids.
  const rename: Record<string, string> = {};
  (spec.charts ?? []).forEach((c, i) => (rename[c.id] = `p${i + 1}`));
  rename.scatter ??= panels.find((p) => p.kind === 'scatter')?.id ?? 'scatter';
  rename.histogram ??= panels.find((p) => p.kind === 'histogram')?.id ?? 'histogram';
  const sources: FilterState['sources'] = {};
  for (const [k, v] of Object.entries(spec.filters.sources)) sources[rename[k] ?? k] = v;
  const { charts: _c, ...rest } = spec;
  return { ...rest, schemaVersion: 2, lookups: [], resultRevisionId: spec.dataset.revisionId, filters: { ...spec.filters, sources }, dashboard: { panels: settle(panels), nextId: next } };
}

export interface RevisionManifest {
  workspaceId: string;
  revId: string;
  parent: string | null;
  createdAt: string;
  engine: string;
  spec: WorkspaceSpec;
  dataRefs: string[];
  digest: string;
}

export interface WorkspacePointer {
  id: string;
  name: string;
  activeRevision: string;
  modifiedAt: string;
}

/** Storage port. IndexedDB in the browser, files in Node, memory in tests. */
export interface WorkspaceStore {
  putChunk(digest: string, bytes: Uint8Array): Promise<void>;
  getChunk(digest: string): Promise<Uint8Array | undefined>;
  putRevision(m: RevisionManifest): Promise<void>;
  getRevision(workspaceId: string, revId: string): Promise<RevisionManifest | undefined>;
  /** Atomically set the pointer only if it currently equals `expected`. Returns false on conflict. */
  compareAndSetPointer(p: WorkspacePointer, expected: string | null): Promise<boolean>;
  getPointer(workspaceId: string): Promise<WorkspacePointer | undefined>;
  listPointers(): Promise<WorkspacePointer[]>;
}

export class ConflictError extends DataCanvasError {
  constructor(public actual: string | null) {
    super('workspace.conflict', 'This workspace was saved somewhere else since you opened it. Reload or save as a fork.');
  }
}

export function specFrom(
  base: DatasetRevision,
  typeOverrides: Record<string, ColumnType>,
  derived: DerivedColumn[],
  filters: FilterState,
  dashboard: DashboardState | ChartSpec[],
  tableColumns: string[],
  extra: { lookups?: LookupSource[]; resultRevisionId?: string; title?: string; notes?: string } = {},
): WorkspaceSpec {
  const dataset = {
    sourceName: base.sourceName,
    sourceSha256: base.sourceSha256,
    schemaHash: base.schemaHash,
    revisionId: base.revisionId,
    importOptions: base.importOptions,
    typeOverrides,
  };
  const common = {
    dataset,
    derived: derived.map((d) => ({ id: d.id, name: d.name, source: d.source })),
    filters: { globalSource: filters.globalSource, sources: filters.sources },
    tableColumns,
  };
  if (Array.isArray(dashboard)) return { schemaVersion: 1, ...common, charts: dashboard };
  return {
    schemaVersion: 2,
    ...common,
    lookups: extra.lookups ?? [],
    resultRevisionId: extra.resultRevisionId ?? base.revisionId,
    dashboard,
    ...(extra.title ? { title: extra.title } : {}),
    ...(extra.notes ? { notes: extra.notes } : {}),
  };
}

export { defaultDashboard };

/** Save a new immutable revision. Every source (base and lookups) is stored as a verified chunk. */
export async function commitRevision(
  store: WorkspaceStore,
  args: { workspaceId: string; name: string; expectedParent: string | null; spec: WorkspaceSpec; source: Uint8Array; lookupSources?: Uint8Array[] },
): Promise<RevisionManifest> {
  const lookups = args.spec.lookups ?? [];
  const extra = args.lookupSources ?? [];
  if (extra.length !== lookups.length) throw new DataCanvasError('workspace.digest', `Expected ${lookups.length} lookup source(s), got ${extra.length}`);
  const pairs: [string, Uint8Array][] = [[args.spec.dataset.sourceSha256, args.source], ...lookups.map((l, i): [string, Uint8Array] => [l.sourceSha256, extra[i]])];
  for (const [want, bytes] of pairs) {
    const digest = await sha256Hex(bytes);
    if (digest !== want) throw new DataCanvasError('workspace.digest', 'Source bytes do not match the dataset digest');
    await store.putChunk(digest, bytes);
    const back = await store.getChunk(digest);
    if (!back || (await sha256Hex(back)) !== digest) throw new DataCanvasError('workspace.chunk', 'Source chunk failed verification after writing');
  }
  const dataRefs = [...new Set(pairs.map(([d]) => d))];
  const body = { workspaceId: args.workspaceId, parent: args.expectedParent, engine: ENGINE_LOCK, spec: args.spec, dataRefs };
  const manifestDigest = await sha256Hex(canonicalJson(body));
  const manifest: RevisionManifest = {
    ...body,
    revId: `r_${manifestDigest.slice(0, 16)}`,
    createdAt: new Date().toISOString(),
    digest: manifestDigest,
  };
  await store.putRevision(manifest); // staged: invisible until the pointer moves
  const ok = await store.compareAndSetPointer(
    { id: args.workspaceId, name: args.name, activeRevision: manifest.revId, modifiedAt: manifest.createdAt },
    args.expectedParent,
  );
  if (!ok) throw new ConflictError((await store.getPointer(args.workspaceId))?.activeRevision ?? null);
  return manifest;
}

/** Reopen a revision and verify its manifest and every source chunk before anything uses them. */
export async function openWorkspace(store: WorkspaceStore, workspaceId: string, revId?: string) {
  const ptr = await store.getPointer(workspaceId);
  if (!ptr) throw new DataCanvasError('workspace.missing', 'No such workspace');
  const m = await store.getRevision(workspaceId, revId ?? ptr.activeRevision);
  if (!m) throw new DataCanvasError('workspace.missing', 'Revision not found');
  if (m.spec.schemaVersion !== 1 && m.spec.schemaVersion !== 2) throw new DataCanvasError('workspace.version', `Unsupported schema version ${m.spec.schemaVersion}`);
  const { revId: _r, createdAt: _c, digest: _d, ...body } = m;
  if ((await sha256Hex(canonicalJson(body))) !== m.digest) throw new DataCanvasError('workspace.tampered', 'Revision manifest digest does not match');
  const read = async (digest: string) => {
    const bytes = await store.getChunk(digest);
    if (!bytes) throw new DataCanvasError('workspace.chunk', 'Source data is missing from storage');
    if ((await sha256Hex(bytes)) !== digest) throw new DataCanvasError('workspace.chunk', 'Source data is damaged');
    return bytes;
  };
  const source = await read(m.spec.dataset.sourceSha256);
  const lookupSources: Uint8Array[] = [];
  for (const l of m.spec.lookups ?? []) lookupSources.push(await read(l.sourceSha256));
  return { pointer: ptr, manifest: m, spec: migrateSpec(m.spec), source, lookupSources };
}

/** In-memory store for tests and as the base for the file store. */
export class MemoryStore implements WorkspaceStore {
  chunks = new Map<string, Uint8Array>();
  revisions = new Map<string, RevisionManifest>();
  pointers = new Map<string, WorkspacePointer>();
  async putChunk(d: string, b: Uint8Array) {
    this.chunks.set(d, b.slice());
  }
  async getChunk(d: string) {
    return this.chunks.get(d);
  }
  async putRevision(m: RevisionManifest) {
    this.revisions.set(`${m.workspaceId}/${m.revId}`, structuredClone(m));
  }
  async getRevision(w: string, r: string) {
    const m = this.revisions.get(`${w}/${r}`);
    return m && structuredClone(m);
  }
  async compareAndSetPointer(p: WorkspacePointer, expected: string | null) {
    const cur = this.pointers.get(p.id)?.activeRevision ?? null;
    if (cur !== expected) return false;
    this.pointers.set(p.id, { ...p });
    return true;
  }
  async getPointer(id: string) {
    return this.pointers.get(id);
  }
  async listPointers() {
    return [...this.pointers.values()];
  }
}

/** Canonical description of a filter state, used in export manifests. */
export function describeFilter(e: Expr | null): unknown {
  return e ? canonicalExpr(e) : null;
}
