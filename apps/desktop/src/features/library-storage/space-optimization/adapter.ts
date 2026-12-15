import { invoke, on } from "@/electron";
import {
  registerSpaceOptimizationAdapter,
  type SpaceOptimizationProgressEvent,
} from "@tau/shared/space-optimization";

registerSpaceOptimizationAdapter({
  inspect: (database, precheck) => invoke("database-space:inspect", database, precheck),
  async run(request, progress) {
    const off = on(
      "database-space:progress",
      (_event: unknown, id: string, event: SpaceOptimizationProgressEvent) => {
        if (id === request.runId) progress(event);
      }
    );
    try {
      return await invoke("database-space:run", request);
    } finally {
      off?.();
    }
  },
  stop: request => invoke("database-space:stop", request),
  retry: request => invoke("database-space:retry", request),
});
