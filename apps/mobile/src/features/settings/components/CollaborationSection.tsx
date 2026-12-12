import { useCollaborationSettingsI18n } from "../collaboration/i18n";
import { mobileDeviceName } from "../../../services/device-name";
import { useAppContext } from "../../../app/AppContext";
import { GroupLabel } from "../../../components/GroupLabel";
import { useNavigator } from "../../../router";
import { Avatar } from "../../collaboration/components/CollaborationUI";
import { useCollaborationRuntime } from "../../collaboration/hooks/useCollaborationRuntime";
import { useCollaborationStore } from "../../collaboration/core/store";
import { GroupCard, GroupNote, GroupRow, IconUsers, IconWifi, ListItem, StatusDot } from "./ui";

function deviceLabel(deviceId: string) {
  if (deviceId.length <= 8) return deviceId;
  return `${deviceId.slice(0, 4)} ···· ${deviceId.slice(-3)}`;
}

export function CollaborationSection() {
  const { t } = useCollaborationSettingsI18n();
  const app = useAppContext();
  const navigator = useNavigator();
  const setting = app.syncSettings.safeSetting;
  const deviceId = useCollaborationStore(state => state.deviceId);
  const status = useCollaborationStore(state => state.status);
  const sessions = useCollaborationStore(state => state.sessions);
  const requests = useCollaborationStore(state => state.requests);
  const error = useCollaborationStore(state => state.error);

  const nickname = mobileDeviceName(setting);
  useCollaborationRuntime();

  const statusText =
    status === "ready"
      ? t("status.ready")
      : status === "starting"
        ? t("status.starting")
        : status === "error"
          ? t("status.error")
          : t("status.offline");
  const statusTone = status === "ready" ? "ok" : status === "error" ? "warn" : "idle";

  const pendingCount = requests.length;

  return (
    <div className="space-y-1 pb-6">
      {/* 身份卡：无账号体系的核心概念——设备即身份 */}
      {/* 外层滚动容器已有 px-4，此处不可再加 mx，否则比下方 GroupCard 窄 32px */}
      <div className="bg-surface shadow-card rounded-[24px] p-5">
        <div className="flex items-center gap-3.5">
          <Avatar id={deviceId ?? "local"} name={nickname} size="lg" online={status === "ready"} />
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2">
              <span className="text-ink-1 truncate text-[18px] font-extrabold">{nickname}</span>
            </div>
            <div className="text-ink-3 mt-1 text-[11.5px]">
              {t("device", { id: deviceId ? deviceLabel(deviceId) : t("device.unregistered") })}
            </div>
          </div>
        </div>
        <div className="border-line-1 text-ink-2 mt-3.5 flex gap-2 border-t pt-3 text-[11.5px] leading-relaxed">
          {t("identity.hint")}
        </div>
      </div>

      <GroupLabel>{t("title")}</GroupLabel>
      <GroupCard>
        <GroupRow>
          <IconWifi />
          <span className="min-w-0 flex-1">
            <span className="text-ink-1 block text-[14px] font-medium">{t("connection")}</span>
            {status === "error" && error ? (
              <span className="text-ink-3 block truncate text-[11.5px]">{error}</span>
            ) : null}
          </span>
          <span className="text-ink-2 flex shrink-0 items-center gap-1.5 text-[12.5px]">
            <StatusDot tone={statusTone} />
            {statusText}
          </span>
        </GroupRow>
        <ListItem
          icon={<IconUsers />}
          label={t("rooms.title")}
          value={
            sessions.length === 0
              ? t("rooms.empty")
              : t("rooms.count", {
                  count: sessions.length,
                  pending: pendingCount > 0 ? t("rooms.pending", { count: pendingCount }) : "",
                })
          }
          onClick={() => navigator.push("collaborationCenter")}
        />
      </GroupCard>

      <GroupNote className="pt-2">{t("server.hint")}</GroupNote>
    </div>
  );
}
