import { compareVersions } from "./release-notes.mjs";

/** 只清理本次更新清单发布的同款文件，避免误删另一平台仍在使用的安装包。 */
export function obsoleteReleaseKeys(directory, version, published, keys) {
  const prefix = `${directory}/Tau-v`;
  const history = [];
  const previous = new Map();
  for (const key of keys) {
    if (!key.startsWith(prefix)) continue;
    const match = /^(\d+\.\d+\.\d+)-([\w.-]+)$/.exec(key.slice(prefix.length));
    if (!match) continue;
    const [, older, suffix] = match;
    if (!published.has(`Tau-v${version}-${suffix}`) || compareVersions(older, version) >= 0)
      continue;

    // 孤立的 blockmap 不能占用上一版安装包的保留名额。
    const installer = suffix.replace(/\.blockmap$/, "");
    history.push({ key, older, installer });
    if (suffix !== installer) continue;
    const last = previous.get(installer);
    if (!last || compareVersions(older, last) > 0) previous.set(installer, older);
  }
  return history
    .filter(({ older, installer }) => {
      const last = previous.get(installer);
      return last && compareVersions(older, last) < 0;
    })
    .map(({ key }) => key);
}

export async function cleanReleaseHistory(client, directory, version, published) {
  try {
    const keys = await client.listKeys(`${directory}/Tau-v`);
    const obsolete = obsoleteReleaseKeys(directory, version, published, keys);
    if (obsolete.length) {
      await client.deleteKeys(obsolete);
      console.log(`▶ 已清理 ${obsolete.length} 个历史产物：\n  ${obsolete.join("\n  ")}`);
    } else {
      console.log("▶ 无需清理历史产物");
    }
  } catch (error) {
    console.warn(`⚠ 发布已成功，历史产物清理未完成：${error?.message ?? error}`);
  }
}
