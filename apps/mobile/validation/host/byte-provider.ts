import { definePlugin } from "@tau/plugins";

export default definePlugin({
  id: "validation.replica-bytes",
  name: "隔离字节存储",
  version: "1.0.1",
  create: () => ({
    activate(context) {
      context.settings.register({
        id: "connection",
        title: "隔离字节存储",
        target: "sync",
        form: {
          groups: [{ title: "连接", fields: [{ key: "url", label: "地址", type: "url" }] }],
        },
      });
      context.sync.register({
        id: "validation.replica-bytes",
        name: "隔离字节存储",
        create(config) {
          if (!config || typeof config !== "object" || Array.isArray(config))
            throw new Error("隔离字节存储配置缺失");
          const url = config.url;
          if (typeof url !== "string" || new URL(url).hostname !== "127.0.0.1")
            throw new Error("验证存储只接受本机服务");
          const request = (path: string, init?: RequestInit) =>
            fetch(new URL(path, url), { ...init, signal: context.signal });
          const put = async (name: string, content: Uint8Array) => {
            const response = await request(`/objects/${encodeURIComponent(name)}`, {
              method: "PUT",
              body: Uint8Array.from(content).buffer,
            });
            if (!response.ok) throw new Error(`字节写入失败：${response.status}`);
            return true;
          };
          return {
            uploadFile: put,
            createFileIfAbsent: put,
            async downloadFile(name) {
              const response = await request(`/objects/${encodeURIComponent(name)}`);
              if (!response.ok) throw new Error(`字节读取失败：${response.status}`);
              return new Uint8Array(await response.arrayBuffer());
            },
            async fileExists(name) {
              const response = await request(`/objects/${encodeURIComponent(name)}`, {
                method: "HEAD",
              });
              if (!response.ok && response.status !== 404)
                throw new Error(`字节检查失败：${response.status}`);
              return response.ok;
            },
            async listFiles(prefix = "") {
              const response = await request(`/objects?prefix=${encodeURIComponent(prefix)}`);
              if (!response.ok) throw new Error(`字节列举失败：${response.status}`);
              return (await response.json()) as { name: string; path: string; size: number }[];
            },
          };
        },
      });
    },
  }),
});
