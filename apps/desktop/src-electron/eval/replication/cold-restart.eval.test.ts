// @vitest-environment node
import { expect, it } from "vitest";
import Database from "better-sqlite3";
import { createServer, request as httpRequest } from "node:http";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createRequire } from "node:module";
import {
  LoopbackReplicaProvider,
  startLocalReplicaRelay,
} from "../../main/modules/database-replication/local-relay";
import { AutomaticReplicaSync, libraryObjectRoot } from "@tau/database-replication/transport";
import {
  readReplicaCheckpoint,
  replicaCheckpointPrefix,
} from "@tau/database-replication/checkpoint-transfer";
import { binding, peer, policies } from "./fixture";

it.runIf(process.env.TAU_COLD_RESTART_STRESS === "1")(
  "历史超过会话缓存后多次进程重开仍只发缺失事实，丢确认及中途崩溃保全队列",
  async () => {
    const directory = resolve("../../output/replica-business/cold-restart", randomUUID());
    mkdirSync(directory, { recursive: true });
    const file = join(directory, "source.db"),
      relayFile = join(directory, "relay.db");
    const source = await peer(undefined, file, "cold-process-source", {
      initialize(db) {
        const insert = db.prepare("INSERT INTO notes(title,body)VALUES(?,?)");
        db.transaction(() => {
          insert.run("edited", "original");
          for (let i = 0; i < 64; i++) insert.run(`protected-${i}`, `original-${i}`);
        })();
        db.prepare("INSERT INTO opaque(bits,wide,real_value)VALUES(?,?,?)").run(
          Buffer.alloc(65536, 121),
          9007199254740993n,
          1.5
        );
      },
    });
    const count = 4205;
    for (let index = 1; index <= count; index++)
      source.write(db =>
        db.prepare("UPDATE notes SET body=? WHERE title='edited'").run(`operation-${index}`)
      );
    source.driver.db.prepare("VACUUM INTO ?").run(join(directory, "before-network.db"));
    source.close();
    const relay = await startLocalReplicaRelay({ database: relayFile });
    const uploads: { name: string; bytes: number; sha256: string; phase: string }[] = [];
    const downloads: { name: string; bytes: number; phase: string }[] = [];
    let phase = "initial";
    let loseAck = false,
      metadataFailure = false;
    const proxy = createServer((incoming, response) => {
      const url = new URL(incoming.url ?? "/", relay.url);
      if (metadataFailure && incoming.method === "GET" && url.pathname === "/objects") {
        metadataFailure = false;
        response.writeHead(503);
        response.end();
        return;
      }
      const hash = createHash("sha256");
      let bytes = 0;
      if (incoming.method === "PUT") {
        const owner = phase;
        incoming.on("data", chunk => {
          bytes += chunk.length;
          hash.update(chunk);
        });
        incoming.on("end", () =>
          uploads.push({
            name: decodeURIComponent(url.pathname.slice("/objects/".length)),
            bytes,
            sha256: hash.digest("hex"),
            phase: owner,
          })
        );
      }
      const upstream = httpRequest(
        url,
        { method: incoming.method, headers: incoming.headers },
        reply => {
          if (
            loseAck &&
            incoming.method === "PUT" &&
            decodeURIComponent(url.pathname).includes("/events/") &&
            reply.statusCode &&
            reply.statusCode < 300
          ) {
            loseAck = false;
            reply.resume();
            incoming.socket.destroy();
            return;
          }
          response.writeHead(reply.statusCode ?? 502, reply.headers);
          if (incoming.method === "GET" && url.pathname.startsWith("/objects/")) {
            let received = 0;
            const owner = phase;
            reply.on("data", chunk => {
              received += chunk.length;
            });
            reply.on("end", () =>
              downloads.push({
                name: decodeURIComponent(url.pathname.slice("/objects/".length)),
                bytes: received,
                phase: owner,
              })
            );
          }
          reply.pipe(response);
        }
      );
      upstream.on("error", () => response.destroy());
      incoming.on("aborted", () => upstream.destroy());
      incoming.pipe(upstream);
    });
    await new Promise<void>(resolve => proxy.listen(0, "127.0.0.1", resolve));
    const address = proxy.address();
    if (!address || typeof address === "string") throw new Error("proxy unavailable");
    const config = join(directory, "fixture-config.json");
    writeFileSync(
      config,
      JSON.stringify({
        database: file,
        binding,
        url: `http://127.0.0.1:${address.port}`,
        token: relay.token,
        policies,
      }),
      { mode: 0o600 }
    );
    const executable = join(directory, "client.mjs"),
      entry = resolve(__dirname, "cold-restart-process.ts");
    const require = createRequire(import.meta.url),
      { build } = await import("esbuild");
    const outcomes: {
      mode: string;
      exit: number;
      operation?: string;
      uploads: number;
      snapshot: string;
    }[] = [];
    const run = async (mode: string, operation?: string, expected = 0) => {
      phase = `${outcomes.length}:${mode}`;
      const before = uploads.length;
      await new Promise<void>((resolve, reject) => {
        const child = spawn(
          process.execPath,
          [executable, config, mode, ...(operation ? [operation] : [])],
          { stdio: ["ignore", "pipe", "pipe"], timeout: 180_000, killSignal: "SIGKILL" }
        );
        let stderr = "";
        child.stderr.on("data", bytes => {
          stderr += bytes;
        });
        child.stdout.resume();
        child.on("error", reject);
        child.on("close", code =>
          code === expected
            ? resolve()
            : reject(new Error(`cold fixture ${mode} exit ${code}: ${stderr}`))
        );
      });
      const snapshot = `stage-${outcomes.length}.db`;
      const saved = new Database(file, { readonly: true });
      try {
        saved.prepare("VACUUM INTO ?").run(join(directory, snapshot));
      } finally {
        saved.close();
      }
      outcomes.push({
        mode,
        exit: expected,
        operation,
        uploads: uploads.length - before,
        snapshot,
      });
    };
    const facts = (items: typeof uploads) =>
      items.filter(item => item.name.includes("/events/") || item.name.includes("/checkpoint"));
    try {
      await build({
        entryPoints: [entry],
        outfile: executable,
        bundle: true,
        platform: "node",
        format: "esm",
        define: { "import.meta.url": JSON.stringify(pathToFileURL(entry).href) },
        plugins: [
          {
            name: "native-fixture-boundaries",
            setup(builder) {
              builder.onResolve({ filter: /^better-sqlite3(?:\/.*)?$/ }, args => ({
                path: require.resolve(args.path),
                external: true,
              }));
              builder.onResolve({ filter: /\.sql\?raw$/ }, args => ({
                path: require.resolve(args.path.slice(0, -4), { paths: [args.resolveDir] }),
                namespace: "sql",
              }));
              builder.onLoad({ filter: /.*/, namespace: "sql" }, args => ({
                contents: readFileSync(args.path, "utf8"),
                loader: "text",
              }));
            },
          },
        ],
      });
      await run("crash-after-sync", undefined, 98);
      const firstFacts = facts(uploads);
      expect(firstFacts.filter(item => item.name.includes("/events/"))).toHaveLength(count);
      expect(new Set(firstFacts.map(item => item.name)).size).toBe(firstFacts.length);
      let start = uploads.length;
      await run("normal");
      expect(facts(uploads.slice(start))).toEqual([]);
      start = uploads.length;
      metadataFailure = true;
      await run("crash-on-failure", "metadata-failure-edit", 97);
      expect(metadataFailure).toBe(false);
      expect(facts(uploads.slice(start))).toEqual([]);
      start = uploads.length;
      await run("normal");
      expect(
        facts(uploads.slice(start)).filter(item => item.name.includes("/events/"))
      ).toHaveLength(1);
      start = uploads.length;
      loseAck = true;
      await run("crash-on-failure", "lost-ack-edit", 97);
      expect(loseAck).toBe(false);
      expect(facts(uploads.slice(start))).toHaveLength(1);
      start = uploads.length;
      await run("normal");
      expect(facts(uploads.slice(start))).toEqual([]);
      const removed = [
        firstFacts.find(item => item.name.includes("/events/"))?.name,
        firstFacts.find(item => item.name.includes("/checkpoint-parts/"))?.name,
      ];
      if (removed.some(name => !name)) throw new Error("nonempty repair fixture required");
      const fault = new Database(relayFile);
      try {
        fault.transaction(() => {
          for (const name of removed) {
            fault.prepare("DELETE FROM object_changes WHERE name=?").run(name);
            fault.prepare("DELETE FROM objects WHERE name=?").run(name);
          }
        })();
      } finally {
        fault.close();
      }
      start = uploads.length;
      await run("normal");
      expect(new Set(facts(uploads.slice(start)).map(item => item.name))).toEqual(new Set(removed));
      const final = new Database(file, { readonly: true });
      try {
        expect(final.prepare("SELECT body FROM notes WHERE title='edited'").pluck().get()).toBe(
          "lost-ack-edit"
        );
        expect(final.prepare("SELECT count(*) FROM replica_events").pluck().get()).toBe(count + 2);
        final.prepare("VACUUM INTO ?").run(join(directory, "final-source.db"));
      } finally {
        final.close();
      }
      phase = "late-join";
      const beforeJoin = uploads.length;
      const remote = new LoopbackReplicaProvider(`http://127.0.0.1:${address.port}`, relay.token);
      const root = replicaCheckpointPrefix(
        libraryObjectRoot(source.configuration.source, source.configuration.epoch),
        { schemaRevision: 1, profile: source.profile.hash },
        source.protocolEpoch
      );
      const target = await peer(
        await readReplicaCheckpoint(remote, root, source.profile),
        join(directory, "target.db"),
        "cold-target"
      );
      const receiver = new AutomaticReplicaSync(
        target,
        {
          get: remote.get.bind(remote),
          putImmutable: remote.putImmutable.bind(remote),
          list: remote.list.bind(remote),
          changes: remote.changes.bind(remote),
        },
        1,
        60_000
      );
      try {
        await receiver.start();
        await receiver.flush();
        expect(
          target.driver.db.prepare("SELECT body FROM notes WHERE title='edited'").pluck().get()
        ).toBe("lost-ack-edit");
        target.driver.db.prepare("VACUUM INTO ?").run(join(directory, "final-target.db"));
        expect(facts(uploads.slice(beforeJoin))).toEqual([]);
      } finally {
        await receiver.stop();
        target.close();
      }
      const sourceReads = downloads.filter(
        item => item.phase !== "late-join" && item.name.includes("/events/")
      );
      writeFileSync(
        join(directory, "summary.json"),
        JSON.stringify(
          {
            directory,
            count,
            uploads,
            downloads,
            outcomes,
            removed,
            operations: ["metadata-failure-edit", "lost-ack-edit"],
          },
          null,
          2
        )
      );
      expect(new Set(sourceReads.map(item => item.name)).size).toBe(sourceReads.length);
      console.info(`[cold-restart] ${directory}`);
    } finally {
      proxy.closeAllConnections();
      await new Promise<void>(resolve => proxy.close(() => resolve()));
      await relay.close();
    }
  },
  240_000
);
