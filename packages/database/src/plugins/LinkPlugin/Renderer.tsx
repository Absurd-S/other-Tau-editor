import { cn } from "@tau/ui";
import type { CellPlugin } from "../../types";
import { TABLE_CELL_SLOT_CLASS } from "../../views/TableView/cellLayout";
import { normalizeUrl } from "./utils";

const Renderer: CellPlugin<unknown>["Renderer"] = ({ value }) => {
  const url = normalizeUrl(String(value ?? ""));
  if (!url) return null;
  return (
    <div className={cn(TABLE_CELL_SLOT_CLASS, "overflow-hidden px-2")}>
      <a
        href={url}
        target="_blank"
        rel="noopener noreferrer"
        onClick={event => event.stopPropagation()}
        className="text-accent-text text-tau-body block min-w-0 truncate underline"
      >
        {String(value)}
      </a>
    </div>
  );
};

export default Renderer;
