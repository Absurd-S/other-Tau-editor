import { TodoPage } from "../TodoPage";
import { useAppContext } from "../../../app/AppContext";
import {
  createPageSchema,
  definePage,
  paramBoolean,
  paramNumber,
  paramOptional,
  useNavigator,
  usePage,
  usePageInstanceContext,
} from "../../../router";

const todoSchema = createPageSchema({
  openCreate: paramBoolean(false),
  requestId: paramOptional(paramNumber()),
});
type TodoParams = typeof todoSchema.type;

function TodoScreen() {
  const navigator = useNavigator();
  const app = useAppContext();
  const ctx = usePageInstanceContext();
  const { params } = usePage<TodoParams>();

  return (
    <TodoPage
      isVisible={ctx.phase === "active"}
      autoOpenCreate={params.openCreate}
      createRequestId={params.requestId}
      onBack={() => navigator.goBack("ui")}
      onOpenDetail={(todoId, groupId) => navigator.push("todoDetail", { todoId, groupId })}
      onError={(error, fallback) => {
        app.presentError(error, fallback);
      }}
      databaseName={
        app.syncSettings.safeSetting?.database?.active ??
        app.bootstrap.databases?.activeDatabase ??
        null
      }
    />
  );
}

export default definePage({
  key: "todo",
  match: "single",
  params: todoSchema.schema,
  component: TodoScreen,
});
