/** 宿主在合并插件信号之前识别本次委派，普通 context.fetch 不继承后台资格。 */
export type ProviderTask =
  | { kind: "foreground" | "replica" | "upload" }
  | { kind: "system"; id: string };

export const providerTasks = new WeakMap<AbortSignal, ProviderTask>();

export function supportsBackground(definition: { readonly background?: unknown }) {
  return definition.background === "scoped-fetch-v1";
}
