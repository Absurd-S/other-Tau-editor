import type { ContentContractDictionary } from "@tau/db-schema/content-contracts";
import { useTransientContentDocument } from "@/hooks/useContentDocument";
import { getFlashcardKit } from "@/services/editorKit";
import { Descendant } from "slate";
import { Editor } from "@tau/editor";

interface RichTextRendererProps {
  content: Descendant[];
  contracts?: ContentContractDictionary;
  className?: string;
}

const RichTextRenderer = ({ content, contracts, className = "" }: RichTextRendererProps) => {
  const kit = getFlashcardKit();
  const draft = useTransientContentDocument(
    contracts ? content : undefined,
    contracts,
    kit,
    true,
    undefined
  );
  if (contracts && !draft.document) return draft.error ? <p role="status">{draft.error}</p> : null;
  return (
    <div className={className}>
      <Editor
        kit={kit}
        document={draft.document}
        initValue={content}
        readonly={true}
        style={{
          outline: "none",
          cursor: "default",
        }}
      />
    </div>
  );
};

export default RichTextRenderer;
