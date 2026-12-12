import Database from "better-sqlite3";
import mainSchema from "@tau/db-schema/schema/main.sql?raw";
import {
  requireMainReplicationPolicies,
  MainReplicationNotReady,
} from "@tau/db-schema/main-replication";
import { readReplicationCatalog } from "@tau/database-replication/catalog";
// @vitest-environment node
import { expect, it } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "@typescript/typescript6";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../../../../..");
function sources(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const file = join(directory, entry.name);
    if (entry.isDirectory()) return entry.name === "__tests__" ? [] : sources(file);
    return /\.tsx?$/.test(entry.name) && !/\.(test|spec)\./.test(entry.name) ? [file] : [];
  });
}
it("同步宿主只按能力处理提供方，不嵌入插件身份分支", () => {
  const files = [
    ...sources(join(root, "packages/database-replication/src")),
    ...[
      "packages/plugins/src/sync.ts",
      "packages/plugins/src/provider-host.ts",
      "apps/desktop/src-electron/main/services/plugin-sync.ts",
      "apps/desktop/src/app/plugins/sync-bridge.ts",
      "apps/mobile/src/app/plugins/replica.ts",
      "apps/mobile/src/services/replica-host.ts",
    ].map(file => join(root, file)),
  ];
  expect(files.length).toBeGreaterThan(0);
  const violations = files.flatMap(file => {
    const text = readFileSync(file, "utf8");
    const source = ts.createSourceFile(
      file,
      text,
      ts.ScriptTarget.Latest,
      true,
      file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS
    );
    const identity = (node: ts.Node): boolean =>
      ts.isIdentifier(node)
        ? /^(pluginId|providerId)$/.test(node.text)
        : ts.isPropertyAccessExpression(node)
          ? /^(pluginId|providerId)$/.test(node.name.text) ||
            (node.name.text === "id" && /(?:sync|provider)/i.test(node.expression.getText(source)))
          : false;
    let found = false;
    const visit = (node: ts.Node) => {
      if (
        ts.isBinaryExpression(node) &&
        [
          ts.SyntaxKind.EqualsEqualsEqualsToken,
          ts.SyntaxKind.ExclamationEqualsEqualsToken,
          ts.SyntaxKind.EqualsEqualsToken,
          ts.SyntaxKind.ExclamationEqualsToken,
        ].includes(node.operatorToken.kind) &&
        ((identity(node.left) && ts.isStringLiteralLike(node.right)) ||
          (identity(node.right) && ts.isStringLiteralLike(node.left)))
      )
        found = true;
      if (
        ts.isSwitchStatement(node) &&
        identity(node.expression) &&
        node.caseBlock.clauses.some(
          clause => ts.isCaseClause(clause) && ts.isStringLiteralLike(clause.expression)
        )
      )
        found = true;
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        ["includes", "has"].includes(node.expression.name.text) &&
        node.arguments.some(identity) &&
        ts.isArrayLiteralExpression(node.expression.expression) &&
        node.expression.expression.elements.some(ts.isStringLiteralLike)
      )
        found = true;
      ts.forEachChild(node, visit);
    };
    visit(source);
    return found ? [file] : [];
  });
  expect(violations).toEqual([]);
});

it("Beta 允许完整主库启用，未分类的插件表仍阻止登记", () => {
  const db = new Database(":memory:");
  try {
    db.exec(mainSchema);
    const catalog = readReplicationCatalog(db);
    expect(catalog.length).toBeGreaterThan(0);
    expect(Object.keys(requireMainReplicationPolicies(catalog)).sort()).toEqual(
      catalog.map(table => table.name).sort()
    );
    db.exec("CREATE TABLE unknown_plugin_data(id INTEGER PRIMARY KEY)");
    expect(() => requireMainReplicationPolicies(readReplicationCatalog(db))).toThrow(
      MainReplicationNotReady
    );
  } finally {
    db.close();
  }
});
