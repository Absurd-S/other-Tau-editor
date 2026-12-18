import {
  forwardRef,
  useCallback,
  useEffect,
  useRef,
  useSyncExternalStore,
  type ComponentProps,
} from "react";
import * as Y from "yjs";
import { replaceText, type ContentSessionTarget, type SharedContent } from "@tau/collaboration";
import { holdRemoteDocumentUpdates, type ContentCollaborationBinding } from "@tau/editor-collab";
import { EditText, type EditTextHandle } from "@tau/ui";
import useContentSession from "@/hooks/useContentSession";
import useCollaborationDocument from "@/hooks/useCollaborationDocument";
import useCollaborationPresence from "@/hooks/useCollaborationPresence";

type Props = ComponentProps<typeof EditText> & {
  contentId: number;
  source: Omit<ContentSessionTarget, "contentId">;
};

type FieldProps = ComponentProps<typeof EditText> & {
  binding?: ContentCollaborationBinding;
  article?: SharedContent;
  frozen?: boolean;
  /** 悬停提示的错误文案 */
  error?: string;
};

/** 按本地内容接入会话的标题（文章 / 项目文档等编辑页） */
const CollaborativeTitle = forwardRef<EditTextHandle, Props>(
  ({ contentId, source, ...props }, ref) => {
    const { entry, error: sessionError } = useContentSession(contentId, source);
    const { binding, article, frozen, error } = useCollaborationDocument(
      entry?.documentId,
      entry?.mode
    );
    return (
      <CollaborativeTitleField
        {...props}
        ref={ref}
        binding={binding}
        article={article}
        frozen={frozen}
        error={error || sessionError}
      />
    );
  }
);

/**
 * 协作标题输入：直接消费调用方已建立的会话绑定（协作页同一视图的正文与标题共用一个
 * binding）。远端改动时按 Y 相对位置恢复本地选区，输入法组合期间不写入共享文本。
 */
export const CollaborativeTitleField = forwardRef<EditTextHandle, FieldProps>(
  ({ binding, article, frozen = false, error, onChange, ...props }, ref) => {
    const subscribeTitle = useCallback(
      (notify: () => void) => {
        const text = binding?.doc.getText("title");
        if (!text) return () => undefined;
        text.observe(notify);
        return () => text.unobserve(notify);
      },
      [binding]
    );
    const readTitle = useCallback(
      () => (binding ? binding.doc.getText("title").toString() : article?.title),
      [binding, article?.title]
    );
    const title = useSyncExternalStore(subscribeTitle, readTitle);
    const presence = useCollaborationPresence(binding, !props.contentEditable || frozen);
    const container = useRef<HTMLSpanElement>(null);
    const input = useRef<EditTextHandle | null>(null);
    const releaseUpdates = useRef<(() => void) | undefined>(undefined);
    const selection = useRef<{ anchor: Y.RelativePosition; focus: Y.RelativePosition } | undefined>(
      undefined
    );
    const callback = useRef(onChange);
    callback.current = onChange;
    const readInput = useCallback(() => {
      const value = input.current?.getValue() ?? "";
      // Chromium 清空可编辑区域后会留下占位的 <br>。
      if (
        value === "\n" &&
        container.current?.querySelector("[contenteditable]")?.innerHTML === "<br>"
      )
        return "";
      return value;
    }, []);
    const commitTitle = useCallback(() => {
      if (releaseUpdates.current || !binding || frozen || !props.contentEditable || !input.current)
        return;
      const title = readInput().slice(0, 500);
      const text = binding.doc.getText("title");
      if (title !== text.toString())
        binding.doc.transact(() => replaceText(text, title), binding.origin);
    }, [binding, frozen, props.contentEditable, readInput]);
    const finishComposition = useCallback(() => {
      const release = releaseUpdates.current;
      if (!release) return;
      releaseUpdates.current = undefined;
      try {
        commitTitle();
      } finally {
        release();
      }
    }, [commitTitle]);
    useEffect(() => {
      if (!binding) return;
      const before = (transaction: Y.Transaction) => {
        selection.current = undefined;
        if (transaction.origin === binding.origin) return;
        const range = window.getSelection();
        if (
          !range?.anchorNode ||
          !container.current?.contains(range.anchorNode) ||
          !range.focusNode
        )
          return;
        const root = container.current.querySelector("[contenteditable]");
        if (!root) return;
        const offset = (node: Node, end: number) => {
          const value = document.createRange();
          value.selectNodeContents(root);
          value.setEnd(node, end);
          return value.toString().length;
        };
        const title = binding.doc.getText("title");
        selection.current = {
          anchor: Y.createRelativePositionFromTypeIndex(
            title,
            Math.min(title.length, offset(range.anchorNode, range.anchorOffset))
          ),
          focus: Y.createRelativePositionFromTypeIndex(
            title,
            Math.min(title.length, offset(range.focusNode, range.focusOffset))
          ),
        };
      };
      binding.doc.on("beforeTransaction", before);
      const flush = binding.flushLocal;
      const flushInputs = () => {
        finishComposition();
        flush?.();
      };
      binding.flushLocal = flushInputs;
      return () => {
        binding.doc.off("beforeTransaction", before);
        if (binding.flushLocal === flushInputs) binding.flushLocal = flush;
        releaseUpdates.current?.();
        releaseUpdates.current = undefined;
      };
    }, [binding, finishComposition]);
    useEffect(() => {
      if (!binding || title === undefined) return;
      if (readInput() !== title) {
        input.current?.setValue(title);
        const text = container.current?.querySelector("[contenteditable]")?.firstChild;
        if (selection.current && text?.nodeType === Node.TEXT_NODE) {
          const anchor = Y.createAbsolutePositionFromRelativePosition(
            selection.current.anchor,
            binding.doc
          );
          const focus = Y.createAbsolutePositionFromRelativePosition(
            selection.current.focus,
            binding.doc
          );
          if (anchor && focus)
            window
              .getSelection()
              ?.setBaseAndExtent(
                text,
                Math.min(anchor.index, text.textContent?.length || 0),
                text,
                Math.min(focus.index, text.textContent?.length || 0)
              );
        }
      }
      selection.current = undefined;
      callback.current?.(title);
    }, [binding, title, readInput]);
    return (
      <span
        ref={container}
        style={{ display: "contents" }}
        title={error}
        onFocusCapture={presence.onFocus}
        onBlurCapture={presence.onBlur}
        onInputCapture={event => {
          if (!(event.nativeEvent as InputEvent).isComposing) commitTitle();
        }}
        onCompositionStartCapture={() => {
          if (binding) releaseUpdates.current ??= holdRemoteDocumentUpdates(binding.doc);
        }}
        onCompositionEndCapture={finishComposition}
      >
        <EditText
          {...props}
          ref={value => {
            input.current = value;
            if (typeof ref === "function") ref(value);
            else if (ref) ref.current = value;
          }}
          contentEditable={props.contentEditable && Boolean(binding) && !frozen}
        />
      </span>
    );
  }
);

CollaborativeTitle.displayName = "CollaborativeTitle";
CollaborativeTitleField.displayName = "CollaborativeTitleField";
export default CollaborativeTitle;
