// MCP JSON 批量导入页（由 pages.ai.ts 收集注册）。

import { definePage } from "../../../router";
import { McpImportPage } from "../McpImportPage";

export default definePage({
  key: "aiMcpImport",
  params: {},
  component: () => <McpImportPage />,
});
