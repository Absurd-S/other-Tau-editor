import { Editor, Range } from "slate";
import useBlockPanelStore from "../stores/useBlockPanelStore";

const getSelectionPosition = () => {
  const selection = window.getSelection();
  if (!selection || selection.rangeCount === 0) {
    return null;
  }

  const range = selection.getRangeAt(0);
  const rect = range.getBoundingClientRect();

  return {
    x: rect.left,
    y: rect.top + rect.height,
  };
};

export const withSlashCommands = (editor: Editor) => {
  const { apply, insertText } = editor;

  editor.apply = operation => {
    const previous = editor.selection;
    apply(operation);
    // 普通输入和退格会自然移动光标，显式移动选区或换段才退出搜索。
    if (operation.type !== "set_selection" && operation.type !== "split_node") return;
    const { ownerEditor, reset } = useBlockPanelStore.getState();
    if (ownerEditor !== editor) return;
    if (previous && editor.selection && Range.equals(previous, editor.selection)) return;
    reset();
  };

  editor.insertText = (text, options) => {
    if (options?.at) return insertText(text, options);
    const state = useBlockPanelStore.getState();
    const { blockPanelVisible, ownerEditor, inputValue, list, reset } = state;
    const isOwner = ownerEditor === editor;

    if (text === "/" && (!blockPanelVisible || !isOwner || list.length === 0)) {
      const position = getSelectionPosition();
      insertText(text, options);
      if (position) {
        useBlockPanelStore.setState({
          blockPanelVisible: true,
          ownerEditor: editor,
          position,
          inputValue: "/",
          list: [],
          activePath: [],
          interactionMode: "keyboard",
        });
      }
      return;
    }

    if (blockPanelVisible && isOwner) {
      if (text === " ") {
        reset();
      } else {
        const position = getSelectionPosition();
        if (position) {
          useBlockPanelStore.setState({
            inputValue: inputValue + text,
            position,
          });
        }
      }
    }
    insertText(text, options);
  };

  return editor;
};
