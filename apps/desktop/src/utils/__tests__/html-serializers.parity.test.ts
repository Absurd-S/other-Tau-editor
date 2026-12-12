import { expect, it } from "vitest";
import { hostElementGroups } from "../../editor-extensions/element-definitions";
import { getContentKit, getFlashcardKit } from "../../services/editorKit";
import useDynamicExtensionsStore from "../../stores/useDynamicExtensionsStore";
import { htmlSerializerRegistry } from "../html-serializers";

it("内置可保存节点均提供静态导出，避免单个节点阻断整篇 Word", async () => {
  await useDynamicExtensionsStore.getState().initExtensions();
  const groups = [
    ...getContentKit().extensions,
    ...getFlashcardKit().extensions,
    ...hostElementGroups,
  ];
  const types = new Set(
    groups.flatMap(group => group.elements?.map(element => element.type) ?? [])
  );
  expect(types.size).toBeGreaterThan(0);
  const missing = [...types].filter(type => !htmlSerializerRegistry.getSerializer(type));
  expect(missing).toEqual([]);
});
