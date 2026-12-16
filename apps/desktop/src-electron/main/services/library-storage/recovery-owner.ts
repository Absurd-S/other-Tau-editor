import type { WebContents } from "electron";
import type { FactRepair } from "../../modules/database-replication/fact-repair";

export interface RecoveryOwner {
  name: string;
  locationId: string;
  check(): void;
  pairing?: { sourceId: string; epoch: string };
  preview?: { token: string; intent: string; backup: string; repair: FactRepair };
}

// 只有本次开库确实失败的窗口可恢复，不接受渲染端指定的数据库文件或补丁。
export const recoveryOwners = new WeakMap<WebContents, RecoveryOwner>();
