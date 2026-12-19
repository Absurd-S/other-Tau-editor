/* eslint-disable react-refresh/only-export-components -- 页面声明由宿主 glob 注册。 */
import { MediaNoteDetailPage } from "../MediaNoteDetailPage";
import {
  createPageSchema,
  definePage,
  paramBoolean,
  paramNumber,
  paramOneOf,
  paramOptional,
  useNavigator,
  usePage,
} from "../../../router";

const mediaNoteDetailSchema = createPageSchema({
  kind: paramOneOf("video", "audio"),
  id: paramNumber(),
  startRecording: paramOptional(paramBoolean()),
  at: paramOptional(paramNumber()),
});

type MediaNoteDetailParams = typeof mediaNoteDetailSchema.type;

function MediaNoteDetailScreen() {
  const { params } = usePage<MediaNoteDetailParams>();
  const navigator = useNavigator();

  return (
    <MediaNoteDetailPage
      kind={params.kind}
      id={params.id}
      startRecording={params.startRecording}
      initialTimeSec={params.at}
      onBack={() => navigator.goBack("ui")}
      onOpenProject={projectId => navigator.push("projectDetail", { projectId })}
    />
  );
}

export default definePage({
  key: "mediaNoteDetail",
  match: "params",
  getId: p => `${p.kind}:${p.id}`,
  params: mediaNoteDetailSchema.schema,
  component: MediaNoteDetailScreen,
});
