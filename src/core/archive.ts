/**
 * Portable workspace archives (C15). One .zip that carries the recipe and every source file,
 * so a workspace can move between machines without any server. Opening an archive treats it as
 * untrusted input: entry names, counts and sizes are checked before anything is inflated, every
 * file is checked against the manifest digest, and the recipe must replay to the recorded ids.
 */
import { strFromU8, strToU8, unzipSync, zipSync, type Zippable } from 'fflate';
import { canonicalJson, sha256Hex } from './hash';
import { APP_VERSION, DataCanvasError, ENGINE_LOCK, SEMANTIC_VERSION } from './types';
import { migrateSpec, type WorkspaceSpec } from './workspace';

export const ARCHIVE_FORMAT = 'datacanvas-archive';
export const ARCHIVE_VERSION = 1;
export const ARCHIVE_LIMITS = { maxEntries: 64, maxEntryBytes: 256 * 1024 * 1024, maxTotalBytes: 512 * 1024 * 1024, maxRatio: 200 };

export interface ArchiveFile {
  path: string;
  sha256: string;
  bytes: number;
}

export interface ArchiveManifest {
  format: typeof ARCHIVE_FORMAT;
  version: number;
  app: string;
  semantics: string;
  engine: string;
  createdAt: string;
  title: string;
  files: ArchiveFile[];
  /** digest of the canonical workspace spec */
  specSha256: string;
}

const SAFE_PATH = /^(workspace\.json|manifest\.json|README\.txt|report\.html|data\/[0-9a-f]{64}\.csv)$/;

export function isSafeEntryName(name: string): boolean {
  return SAFE_PATH.test(name);
}

export async function packArchive(args: {
  spec: WorkspaceSpec;
  sources: Uint8Array[];
  reportHtml?: string;
  createdAt?: string;
}): Promise<{ zip: Uint8Array; manifest: ArchiveManifest }> {
  const spec = args.spec;
  const digests = [spec.dataset.sourceSha256, ...(spec.lookups ?? []).map((l) => l.sourceSha256)];
  if (args.sources.length !== digests.length) throw new DataCanvasError('archive.sources', `Expected ${digests.length} source file(s), got ${args.sources.length}`);
  const entries: Record<string, Uint8Array> = {};
  for (const [i, bytes] of args.sources.entries()) {
    const d = await sha256Hex(bytes);
    if (d !== digests[i]) throw new DataCanvasError('archive.sources', 'A source file does not match its recorded digest');
    entries[`data/${d}.csv`] = bytes;
  }
  const specJson = JSON.stringify(spec, null, 2) + '\n';
  entries['workspace.json'] = strToU8(specJson);
  if (args.reportHtml) entries['report.html'] = strToU8(args.reportHtml);
  const title = spec.title ?? spec.dataset.sourceName;
  entries['README.txt'] = strToU8(
    `DataCanvas workspace archive\n\nTitle: ${title}\nCreated with DataCanvas ${APP_VERSION} (${SEMANTIC_VERSION}).\n\n` +
      'Open it with "Open archive" in DataCanvas, or check it with:\n  npm run cli -- verify <file.zip>\n\n' +
      'workspace.json is the recipe (import options, joins, formulas, filters, dashboard).\n' +
      'data/ holds the original source files, named by their SHA-256.\nreport.html, when present, is a static snapshot of the dashboard.\n',
  );
  const files: ArchiveFile[] = [];
  for (const path of Object.keys(entries).sort()) files.push({ path, sha256: await sha256Hex(entries[path]), bytes: entries[path].byteLength });
  const manifest: ArchiveManifest = {
    format: ARCHIVE_FORMAT,
    version: ARCHIVE_VERSION,
    app: `datacanvas@${APP_VERSION}`,
    semantics: SEMANTIC_VERSION,
    engine: ENGINE_LOCK,
    createdAt: args.createdAt ?? new Date().toISOString(),
    title,
    files,
    specSha256: await sha256Hex(canonicalJson(spec)),
  };
  entries['manifest.json'] = strToU8(JSON.stringify(manifest, null, 2) + '\n');
  // Fixed timestamps keep archives byte-stable for the same content.
  const zippable: Zippable = {};
  for (const [k, v] of Object.entries(entries)) zippable[k] = [v, { mtime: new Date('2026-01-01T00:00:00Z'), level: k.startsWith('data/') ? 6 : 9 }];
  return { zip: zipSync(zippable), manifest };
}

export interface OpenedArchive {
  manifest: ArchiveManifest;
  spec: WorkspaceSpec;
  source: Uint8Array;
  lookupSources: Uint8Array[];
  reportHtml?: string;
}

export async function openArchive(zip: Uint8Array): Promise<OpenedArchive> {
  if (zip.byteLength > ARCHIVE_LIMITS.maxTotalBytes) throw new DataCanvasError('archive.size', 'Archive is too large');
  let entries = 0;
  let total = 0;
  const problems: string[] = [];
  let files: Record<string, Uint8Array>;
  try {
    files = unzipSync(zip, {
      filter: (f) => {
        entries++;
        if (entries > ARCHIVE_LIMITS.maxEntries) problems.push('too many entries');
        if (!isSafeEntryName(f.name)) problems.push(`unexpected entry ${JSON.stringify(f.name.slice(0, 80))}`);
        if (f.originalSize > ARCHIVE_LIMITS.maxEntryBytes) problems.push(`${f.name} is too large`);
        if (f.size > 0 && f.originalSize / f.size > ARCHIVE_LIMITS.maxRatio && f.originalSize > 1024 * 1024) problems.push(`${f.name} has a suspicious compression ratio`);
        total += f.originalSize;
        if (total > ARCHIVE_LIMITS.maxTotalBytes) problems.push('archive expands too far');
        return problems.length === 0;
      },
    });
  } catch (e) {
    throw new DataCanvasError('archive.zip', `Not a readable zip file (${(e as Error).message})`);
  }
  if (problems.length) throw new DataCanvasError('archive.unsafe', 'Archive refused', [...new Set(problems)].slice(0, 10));
  const read = (name: string) => {
    const f = files[name];
    if (!f) throw new DataCanvasError('archive.missing', `Archive has no ${name}`);
    return f;
  };
  let manifest: ArchiveManifest;
  let spec: WorkspaceSpec;
  try {
    manifest = JSON.parse(strFromU8(read('manifest.json')));
    spec = JSON.parse(strFromU8(read('workspace.json')));
  } catch (e) {
    if (e instanceof DataCanvasError) throw e;
    throw new DataCanvasError('archive.json', 'Archive metadata is not valid JSON');
  }
  if (manifest.format !== ARCHIVE_FORMAT) throw new DataCanvasError('archive.format', 'Not a DataCanvas archive');
  if (manifest.version > ARCHIVE_VERSION) throw new DataCanvasError('archive.version', `Archive version ${manifest.version} is newer than this app supports`);
  const listed = new Set(manifest.files.map((f) => f.path));
  for (const name of Object.keys(files)) if (name !== 'manifest.json' && !listed.has(name)) throw new DataCanvasError('archive.extra', `Archive has an unlisted file ${name}`);
  for (const f of manifest.files) {
    const bytes = read(f.path);
    if (bytes.byteLength !== f.bytes || (await sha256Hex(bytes)) !== f.sha256) throw new DataCanvasError('archive.digest', `${f.path} does not match the manifest`);
  }
  if ((await sha256Hex(canonicalJson(spec))) !== manifest.specSha256) throw new DataCanvasError('archive.digest', 'workspace.json does not match the manifest');
  const upgraded = migrateSpec(spec);
  const source = read(`data/${upgraded.dataset.sourceSha256}.csv`);
  const lookupSources = (upgraded.lookups ?? []).map((l) => read(`data/${l.sourceSha256}.csv`));
  return { manifest, spec: upgraded, source, lookupSources, ...(files['report.html'] ? { reportHtml: strFromU8(files['report.html']) } : {}) };
}
