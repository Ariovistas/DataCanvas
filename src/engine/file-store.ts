/** Workspace store on disk for Node (CLI demo). Same contract as the browser's IndexedDB store. */
import { mkdir, readFile, rename, writeFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import type { RevisionManifest, WorkspacePointer, WorkspaceStore } from '../core/workspace';

const replacer = (_k: string, v: unknown) => (typeof v === 'bigint' ? { $int64: v.toString() } : v);
const reviver = (_k: string, v: unknown) =>
  v && typeof v === 'object' && Object.keys(v).length === 1 && '$int64' in (v as object) ? BigInt((v as { $int64: string }).$int64) : v;

export class FileStore implements WorkspaceStore {
  constructor(private root: string) {}
  private async atomicWrite(file: string, data: string | Uint8Array) {
    await mkdir(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
    await writeFile(tmp, data);
    await rename(tmp, file);
  }
  private safe(s: string) {
    if (!/^[A-Za-z0-9_-]+$/.test(s)) throw new Error(`Unsafe id ${s}`);
    return s;
  }
  async putChunk(d: string, b: Uint8Array) {
    await this.atomicWrite(path.join(this.root, 'chunks', this.safe(d)), b);
  }
  async getChunk(d: string) {
    try {
      return new Uint8Array(await readFile(path.join(this.root, 'chunks', this.safe(d))));
    } catch {
      return undefined;
    }
  }
  async putRevision(m: RevisionManifest) {
    await this.atomicWrite(path.join(this.root, 'revisions', this.safe(m.workspaceId), `${this.safe(m.revId)}.json`), JSON.stringify(m, replacer, 2));
  }
  async getRevision(w: string, r: string) {
    try {
      return JSON.parse(await readFile(path.join(this.root, 'revisions', this.safe(w), `${this.safe(r)}.json`), 'utf8'), reviver) as RevisionManifest;
    } catch {
      return undefined;
    }
  }
  async getPointer(id: string) {
    try {
      return JSON.parse(await readFile(path.join(this.root, 'workspaces', `${this.safe(id)}.json`), 'utf8')) as WorkspacePointer;
    } catch {
      return undefined;
    }
  }
  async compareAndSetPointer(p: WorkspacePointer, expected: string | null) {
    // Single-process CLI: read-check-write is enough here. The browser store uses one IndexedDB transaction.
    const cur = (await this.getPointer(p.id))?.activeRevision ?? null;
    if (cur !== expected) return false;
    await this.atomicWrite(path.join(this.root, 'workspaces', `${this.safe(p.id)}.json`), JSON.stringify(p, null, 2));
    return true;
  }
  async listPointers() {
    try {
      const files = await readdir(path.join(this.root, 'workspaces'));
      const out: WorkspacePointer[] = [];
      for (const f of files.filter((f) => f.endsWith('.json'))) {
        const p = await this.getPointer(f.slice(0, -5));
        if (p) out.push(p);
      }
      return out;
    } catch {
      return [];
    }
  }
}
