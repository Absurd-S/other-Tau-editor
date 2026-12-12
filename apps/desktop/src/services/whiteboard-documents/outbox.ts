import { alternateWhiteboardDatabaseName } from "@/types/whiteboard-document";
import type { PendingWhiteboardUpdate, WhiteboardOutbox } from "./client";
export class IndexedWhiteboardOutbox implements WhiteboardOutbox {
  private opening?: Promise<IDBDatabase>;
  private database(): Promise<IDBDatabase> {
    return (this.opening ??= new Promise((resolve, reject) => {
      const request = indexedDB.open("tau-whiteboard-outbox", 1);
      request.onupgradeneeded = () =>
        request.result.createObjectStore("updates", { keyPath: "batchId" });
      request.onerror = () => {
        this.opening = undefined;
        reject(request.error);
      };
      request.onsuccess = () => {
        const db = request.result;
        db.onclose = db.onversionchange = () => {
          this.opening = undefined;
          db.close();
        };
        resolve(db);
      };
    }));
  }
  private async transaction<T>(
    mode: IDBTransactionMode,
    run: (store: IDBObjectStore) => IDBRequest<T>
  ): Promise<T> {
    const db = await this.database();
    return new Promise((resolve, reject) => {
      const transaction = db.transaction("updates", mode, { durability: "strict" });
      let request: IDBRequest<T>;
      try {
        request = run(transaction.objectStore("updates"));
      } catch (error) {
        transaction.abort();
        reject(error);
        return;
      }
      transaction.oncomplete = () => resolve(request.result);
      transaction.onabort = () =>
        reject(transaction.error ?? request.error ?? new Error("白板草稿写入中止"));
      transaction.onerror = () => reject(transaction.error ?? request.error);
    });
  }
  async list(
    databaseName: string,
    documentId: string,
    includeDatabaseAlias = false
  ): Promise<PendingWhiteboardUpdate[]> {
    const records = await this.transaction("readonly", store => store.getAll());
    return records.filter(
      (record: PendingWhiteboardUpdate) =>
        record.documentId === documentId &&
        (record.databaseName === databaseName ||
          (includeDatabaseAlias &&
            record.databaseName === alternateWhiteboardDatabaseName(databaseName)))
    );
  }
  async put(record: PendingWhiteboardUpdate): Promise<void> {
    await this.transaction("readwrite", store => store.put(record));
  }
  async remove(batchIds: readonly string[]): Promise<void> {
    if (!batchIds.length) return;
    // 同一耐久回执的草稿一并删除，中断时保留完整的重试批次。
    await this.transaction("readwrite", store => {
      let request = store.delete(batchIds[0]);
      for (let i = 1; i < batchIds.length; i++) request = store.delete(batchIds[i]);
      return request;
    });
  }
}
