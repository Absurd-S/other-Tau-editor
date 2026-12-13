import { BrowserWindow, type WebContents } from "electron";
import { settingCommands } from "@tau/contracts";
import { backgroundPreferenceCommands } from "@/commands/contracts/background-preferences";
import { hardwareAccelerationCommands } from "@/commands/contracts/hardware-acceleration";
import {
  backgroundPreferencesSnapshot,
  updateBackgroundPreferences,
} from "../services/background-preferences";
import {
  hardwareAccelerationSnapshot,
  updateHardwareAcceleration,
} from "../services/hardware-acceleration";
import userSetting from "./user-setting";
import { registerModelStorageCommands } from "../services/model-storage-host";
import { registerLibraryStorageCommands } from "../services/library-storage/host";
import { quickTodoShortcutCommands } from "@/commands/contracts/quick-todo-shortcut";
import {
  quickTodoShortcutSnapshot,
  updateQuickTodoShortcut,
} from "../services/quick-todo-shortcut";
import { Module } from "../types/module";

class SettingModule implements Module {
  name: string;
  constructor() {
    this.name = "setting";
  }

  async init() {
    registerModelStorageCommands();
    registerLibraryStorageCommands();
    quickTodoShortcutCommands.read.register(() => quickTodoShortcutSnapshot());
    quickTodoShortcutCommands.update.register((event, combo) => {
      const sender = event.sender as WebContents;
      const window = BrowserWindow.fromWebContents(sender);
      if (!window || event.senderFrame !== sender.mainFrame || !window.isFocused())
        throw new Error("请在前台设置页修改快速待办快捷键");
      return updateQuickTodoShortcut(combo);
    });
    hardwareAccelerationCommands.read.register(() => hardwareAccelerationSnapshot());
    hardwareAccelerationCommands.update.register((event, enabled) => {
      const sender = event.sender as WebContents;
      const window = BrowserWindow.fromWebContents(sender);
      if (!window || event.senderFrame !== sender.mainFrame) throw new Error("设置调用窗口无效");
      if (!window.isFocused()) throw new Error("请在前台设置页更改硬件加速设置");
      return updateHardwareAcceleration(enabled);
    });
    backgroundPreferenceCommands.read.register(() => backgroundPreferencesSnapshot());
    backgroundPreferenceCommands.update.register((event, patch) => {
      const sender = event.sender as WebContents;
      const window = BrowserWindow.fromWebContents(sender);
      if (!window || event.senderFrame !== sender.mainFrame) throw new Error("后台调用窗口无效");
      if (!window.isFocused()) throw new Error("请在前台设置页更改后台运行设置");
      return updateBackgroundPreferences(patch);
    });
    settingCommands.read.register(async () => {
      return this.readSetting();
    });
    settingCommands.write.register(async (_event, setting) => {
      return this.writeSetting(setting);
    });
  }

  async readSetting() {
    return JSON.stringify(await userSetting.getSettingSnapshot());
  }

  async writeSetting(setting: string) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(setting);
    } catch {
      throw new Error("SETTING_INVALID: 设置文件格式无效");
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
      throw new Error("SETTING_INVALID: 设置必须是对象");
    await userSetting.handleSetUserSetting(parsed as Record<string, unknown>);
  }
}

export default new SettingModule();
