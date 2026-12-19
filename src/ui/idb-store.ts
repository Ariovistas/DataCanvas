/** IndexedDB workspace store. The pointer update happens inside one readwrite transaction. */
import type { RevisionManifest, WorkspacePointer, WorkspaceStore } from '../core/workspace';

const DB_NAME = 'datacanvas';
const VERSION = 1;

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      db.createObjectStore('chunk');
      db.createObjectStore('revision');
      db.createObjectStore('workspace', { keyPath: 'id' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function done<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export class IdbStore implements WorkspaceStore {
  private db = open();
  private async tx(store: string, mode: IDBTransactionMode) {
    return (await this.db).transaction(store, mode).objectStore(store);
  }
  async putChunk(d: string, b: Uint8Array) {
    await done((await this.tx('chunk', 'readwrite')).put(b, d));
  }
  async getChunk(d: string) {
    return (await done((await this.tx('chunk', 'readonly')).get(d))) as Uint8Array | undefined;
  }
  async putRevision(m: RevisionManifest) {
    await done((await this.tx('revision', 'readwrite')).put(m, `${m.workspaceId}/${m.revId}`));
  }
  async getRevision(w: string, r: string) {
    return (await done((await this.tx('revision', 'readonly')).get(`${w}/${r}`))) as RevisionManifest | undefined;
  }
  async getPointer(id: string) {
    return (await done((await this.tx('workspace', 'readonly')).get(id))) as WorkspacePointer | undefined;
  }
  async listPointers() {
    return (await done((await this.tx('workspace', 'readonly')).getAll())) as WorkspacePointer[];
  }
  async compareAndSetPointer(p: WorkspacePointer, expected: string | null): Promise<boolean> {
    const db = await this.db;
    return new Promise((resolve, reject) => {
      const tx = db.transaction('workspace', 'readwrite');
      const os = tx.objectStore('workspace');
      let ok = false;
      const get = os.get(p.id);
      get.onsuccess = () => {
        const cur = (get.result as WorkspacePointer | undefined)?.activeRevision ?? null;
        if (cur === expected) {
          os.put(p);
          ok = true;
        }
      };
      tx.oncomplete = () => resolve(ok);
      tx.onerror = () => reject(tx.error);
    });
  }
}
