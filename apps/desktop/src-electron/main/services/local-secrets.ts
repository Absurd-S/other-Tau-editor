import { app, safeStorage } from "electron";
import Database from "better-sqlite3";
import path from "node:path";

interface Cipher {
  encrypt(value: string): Buffer;
  decrypt(value: Buffer): string;
}

/** 系统加密和本机SQLite共用原子边界；损坏或不可解密的材料不降级为缺失。 */
export class LocalSecrets {
  private store: Database.Database | undefined;
  constructor(
    private readonly open: () => Database.Database,
    private readonly cipher: () => Cipher
  ) {}
  private database(): Database.Database {
    if (this.store) return this.store;
    const db = this.open();
    try {
      db.exec(`CREATE TABLE IF NOT EXISTS secrets (
        workspace TEXT NOT NULL, plugin TEXT NOT NULL, key TEXT NOT NULL, value BLOB NOT NULL,
        PRIMARY KEY (workspace, plugin, key)
      ) WITHOUT ROWID`);
      return (this.store = db);
    } catch (error) {
      db.close();
      throw error;
    }
  }
  get(workspace: string, plugin: string, key: string): string | undefined {
    const row = this.database()
      .prepare<[string, string, string], { value: Buffer }>(
        "SELECT value FROM secrets WHERE workspace=? AND plugin=? AND key=?"
      )
      .get(workspace, plugin, key);
    return row && this.cipher().decrypt(row.value);
  }
  set(workspace: string, plugin: string, key: string, value: string): void {
    const encrypted = this.cipher().encrypt(value);
    this.database()
      .prepare("INSERT OR REPLACE INTO secrets VALUES (?,?,?,?)")
      .run(workspace, plugin, key, encrypted);
  }
  compare(
    workspace: string,
    plugin: string,
    key: string,
    expected: string | undefined,
    value: string
  ): boolean {
    return this.database()
      .transaction(() => {
        if (this.get(workspace, plugin, key) !== expected) return false;
        this.set(workspace, plugin, key, value);
        if (this.get(workspace, plugin, key) !== value) throw new Error("安全存储写入核验失败");
        return true;
      })
      .immediate();
  }
  delete(workspace: string, plugin: string, key: string): void {
    this.database()
      .prepare("DELETE FROM secrets WHERE workspace=? AND plugin=? AND key=?")
      .run(workspace, plugin, key);
  }
  clear(workspace: string, plugin: string): void {
    this.database()
      .prepare("DELETE FROM secrets WHERE workspace=? AND plugin=?")
      .run(workspace, plugin);
  }
  summary(workspace: string) {
    return this.database()
      .prepare<[string], { plugin: string; count: number }>(
        "SELECT plugin, COUNT(*) AS count FROM secrets WHERE workspace=? GROUP BY plugin"
      )
      .all(workspace)
      .map(row => ({ pluginId: row.plugin, count: row.count }));
  }
  close(): void {
    this.store?.close();
    this.store = undefined;
  }
}

export const localSecretsPath = () => path.join(app.getPath("userData"), "plugin-secrets.sqlite");
export function systemCipher(): Cipher {
  if (
    !safeStorage.isEncryptionAvailable() ||
    (process.platform === "linux" && safeStorage.getSelectedStorageBackend() === "basic_text")
  )
    throw new Error("系统安全存储不可用");
  return {
    encrypt: value => safeStorage.encryptString(value),
    decrypt: value => safeStorage.decryptString(value),
  };
}

export const localSecrets = new LocalSecrets(() => new Database(localSecretsPath()), systemCipher);
