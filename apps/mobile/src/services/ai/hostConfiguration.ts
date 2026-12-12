import type { MobileAiOptions } from "./service";
import { applySkillPreferences } from "../aiChat/capabilityPreferences";

export const hostAiOptions: MobileAiOptions = {
  prepareInput: async content => (await import("../aiChat/mentions")).prepareMobileInput(content),
  preparePrompt: async request =>
    request.interactionMode === "host"
      ? (await import("../aiChat/systemPrompt")).buildChatSystemPrompt()
      : undefined,
  skillPolicy: applySkillPreferences,
};
