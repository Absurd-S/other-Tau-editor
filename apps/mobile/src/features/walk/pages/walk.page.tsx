import { createPageSchema, definePage, paramOptional, paramString, usePage } from "../../../router";
import { WalkPage } from "../WalkPage";

const walkSchema = createPageSchema({
  from: paramOptional(paramString()),
});

type WalkParams = typeof walkSchema.type;

function WalkScreen() {
  const { params } = usePage<WalkParams>();
  return <WalkPage from={params.from} />;
}

export default definePage({
  key: "walk",
  match: "single",
  params: walkSchema.schema,
  component: WalkScreen,
});
