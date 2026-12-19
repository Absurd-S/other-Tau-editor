/* eslint-disable react-refresh/only-export-components -- 页面声明由宿主 glob 注册。 */
import { MediaNotesPage } from "../MediaNotesPage";
import { definePage, useNavigator } from "../../../router";

function MediaNotesScreen() {
  const navigator = useNavigator();

  return (
    <MediaNotesPage
      onBack={() => navigator.goBack("ui")}
      onOpenDetail={(kind, id, options) =>
        navigator.push("mediaNoteDetail", {
          kind,
          id,
          ...(options?.startRecording ? { startRecording: true } : {}),
        })
      }
      onOpenPluginSettings={pluginId => navigator.push("pluginDetail", { pluginId })}
    />
  );
}

export default definePage({
  key: "mediaNotes",
  match: "single",
  params: {},
  component: MediaNotesScreen,
});
