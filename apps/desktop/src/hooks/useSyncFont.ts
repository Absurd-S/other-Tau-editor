import { useEffect, useRef } from "react";
import useSettingStore from "@/stores/useSettingStore.ts";
import { applyWindowFont, readCachedWindowFont } from "./applyWindowFont";

export default function useSyncFont() {
  const inited = useSettingStore(state => state.inited);
  const fontSetting = useSettingStore(state => state.setting.fontSetting);
  const initialFontRef = useRef(fontSetting);

  useEffect(() => {
    // 后端设置尚未到达时保留首帧已恢复的字体缓存，避免默认字体短暂覆盖导致闪烁
    if (!inited && fontSetting === initialFontRef.current) {
      const cached = readCachedWindowFont();
      if (cached) {
        applyWindowFont(cached, { persist: false });
        return;
      }
    }
    applyWindowFont(fontSetting, {
      persist: inited || fontSetting !== initialFontRef.current,
    });
  }, [inited, fontSetting]);
}
