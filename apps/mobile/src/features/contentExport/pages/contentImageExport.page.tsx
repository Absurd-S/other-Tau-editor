import { ContentImageExportPage } from "../ContentImageExportPage";
import {
  createPageSchema,
  definePage,
  paramNumber,
  paramOptional,
  paramString,
  useNavigator,
  usePage,
} from "../../../router";

const imageExportSchema = createPageSchema({
  contentId: paramNumber(),
  title: paramOptional(paramString()),
  updatedAt: paramOptional(paramNumber()),
});
type ImageExportParams = typeof imageExportSchema.type;

function ContentImageExportScreen() {
  const { params } = usePage<ImageExportParams>();
  const navigator = useNavigator();

  return (
    <ContentImageExportPage
      contentId={params.contentId}
      title={params.title}
      updatedAt={params.updatedAt}
      onBack={() => navigator.goBack("ui")}
    />
  );
}

export default definePage({
  key: "contentImageExport",
  layer: "overlay",
  match: "single",
  params: imageExportSchema.schema,
  component: ContentImageExportScreen,
});
