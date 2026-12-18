/** 面板重挂载时恢复最近的会话状态，淘汰后可按需重建。 */
export function createChatViewCache<T>() {
  const entries = new Map<string, T>();
  return {
    get(key: string) {
      const value = entries.get(key);
      if (value !== undefined) {
        entries.delete(key);
        entries.set(key, value);
      }
      return value;
    },
    set(key: string, value: T) {
      entries.delete(key);
      entries.set(key, value);
      if (entries.size > 128) {
        const oldest = entries.keys().next().value;
        if (oldest !== undefined) entries.delete(oldest);
      }
    },
    delete: (key: string) => entries.delete(key),
  };
}
