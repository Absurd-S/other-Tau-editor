import useSettingStore from "@/stores/useSettingStore";
import { useWindowReadConnection } from "./useDatabaseCommands";

export default function useDatabaseConnected() {
  const active = useSettingStore(state => state.setting.database.active);
  return Boolean(useWindowReadConnection(active));
}
