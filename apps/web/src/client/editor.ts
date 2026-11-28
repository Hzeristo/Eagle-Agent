import { Editor } from "@tiptap/core";
import { Mathematics } from "@tiptap/extension-mathematics";
import Placeholder from "@tiptap/extension-placeholder";
import { Markdown } from "@tiptap/markdown";
import StarterKit from "@tiptap/starter-kit";

type EditorView = Editor["view"];
type ProseMirrorNode = Editor["state"]["doc"];
type ProseMirrorMark = ProseMirrorNode["marks"][number];

export interface PromptMarkdownEditorOptions {
  readonly initialValue?: string;
  readonly minHeight?: string;
  readonly onCancel?: () => void;
  readonly onChange?: () => void;
  readonly onEscape?: () => boolean;
  readonly onModSubmit?: () => void;
  readonly onSubmit?: () => void;
  readonly placeholder?: string;
}

export type PromptMarkdownEditor = Editor & {
  setPlaceholder: (nextText: string) => void;
};

const markdownEditors = new WeakMap<HTMLElement, PromptMarkdownEditor>();

function visibleOffsetAtCursor(
  source: string,
  rendered: string,
  cursor: number,
): number {
  let renderedOffset = 0;
  for (const character of source.slice(0, cursor)) {
    if (character === rendered[renderedOffset]) renderedOffset += 1;
  }
  return renderedOffset;
}

function parseMarkdownAtCursor(editor: Editor): {
  readonly contentEnd: number;
  readonly contentStart: number;
  readonly nextCursor: number;
  readonly parsedBlock: ProseMirrorNode;
} | null {
  const { selection } = editor.state;
  if (!selection.empty) return null;
  const { $from } = selection;
  const block = $from.parent;
  if (!block.isTextblock || block.type.name === "codeBlock") return null;
  let textNode: ProseMirrorNode | null = null;
  let textOffset = 0;
  block.forEach((node, offset) => {
    if (!node.isText || node.marks.length > 0) return;
    if (
      $from.parentOffset < offset ||
      $from.parentOffset > offset + node.nodeSize
    ) {
      return;
    }
    textNode = node;
    textOffset = offset;
  });
  const foundTextNode = textNode as ProseMirrorNode | null;
  if (!foundTextNode || !foundTextNode.text) return null;

  const rawText = foundTextNode.text;
  const source = rawText.trim();
  if (!source) return null;
  const leadingWhitespace = rawText.length - rawText.trimStart().length;
  const contentStart = $from.start() + textOffset + leadingWhitespace;
  const contentEnd = contentStart + source.length;
  if ($from.pos < contentStart || $from.pos > contentEnd) return null;
  if (!editor.markdown) return null;

  const parsedDocument = editor.schema.nodeFromJSON(
    editor.markdown.parse(source),
  );
  const parsedBlock = parsedDocument.firstChild;
  if (
    parsedDocument.childCount !== 1 ||
    parsedBlock?.type.name !== "paragraph"
  ) {
    return null;
  }
  const originalContent = block.content.cut(
    contentStart - $from.start(),
    contentEnd - $from.start(),
  );
  if (parsedBlock.content.eq(originalContent)) return null;

  const cursorOffset = $from.pos - contentStart;
  const nextCursor =
    contentStart +
    visibleOffsetAtCursor(source, parsedBlock.textContent, cursorOffset);
  return { parsedBlock, contentStart, contentEnd, nextCursor };
}

function normalizeMarkdownInput(editor: Editor): void {
  const parsed = parseMarkdownAtCursor(editor);
  if (!parsed) return;
  editor
    .chain()
    .command(({ tr }) => {
      tr.replaceWith(
        parsed.contentStart,
        parsed.contentEnd,
        parsed.parsedBlock.content,
      );
      return true;
    })
    .setTextSelection(parsed.nextCursor)
    .command(({ tr }) => {
      tr.setStoredMarks(tr.selection.$from.marks());
      return true;
    })
    .run();
}

function insertSpaceAndExitMarks(
  view: EditorView,
  from: number,
  to: number,
): boolean {
  if (from !== to || view.composing) return false;
  const activeMarks =
    view.state.storedMarks ?? view.state.doc.resolve(from).marks();
  if (
    activeMarks.length === 0 ||
    activeMarks.some((mark: ProseMirrorMark) => Boolean(mark.type.spec.code))
  ) {
    return false;
  }
  view.dispatch(
    view.state.tr
      .setStoredMarks([])
      .insertText(" ", from, to)
      .setStoredMarks([])
      .scrollIntoView(),
  );
  return true;
}

export function createMarkdownEditor(
  host: HTMLElement,
  options: PromptMarkdownEditorOptions = {},
): PromptMarkdownEditor {
  const {
    initialValue = "",
    minHeight = "30px",
    placeholder = "输入消息…… (Enter 发送，Shift+Enter 换行)",
    onSubmit,
    onModSubmit,
    onCancel,
    onEscape,
    onChange,
  } = options;

  let editor!: PromptMarkdownEditor;
  let skipNormalization = false;
  let normalizing = false;
  let compositionActive = false;
  let compositionEndTimer: number | null = null;
  let hasPendingInput = false;
  let dynamicPlaceholder = placeholder;

  function flushMarkdownInput(): void {
    if (
      !hasPendingInput ||
      normalizing ||
      compositionActive ||
      editor.isDestroyed ||
      editor.view.composing
    ) {
      return;
    }
    hasPendingInput = false;
    normalizing = true;
    try {
      if (editor.isEmpty) {
        if (editor.state.storedMarks?.length) {
          editor.view.dispatch(editor.state.tr.setStoredMarks([]));
        }
      } else if (!skipNormalization) {
        normalizeMarkdownInput(editor);
      }
    } finally {
      normalizing = false;
    }
  }

  function beginComposition(): boolean {
    compositionActive = true;
    if (compositionEndTimer !== null) {
      window.clearTimeout(compositionEndTimer);
      compositionEndTimer = null;
    }
    return false;
  }

  const mathematics = Mathematics.configure({
    inlineOptions: {
      onClick: (node, pos) => {
        if (!editor) return;
        skipNormalization = true;
        editor
          .chain()
          .focus()
          .insertContentAt(
            { from: pos, to: pos + node.nodeSize },
            `$${String(node.attrs.latex ?? "")}$`,
          )
          .run();
        queueMicrotask(() => {
          skipNormalization = false;
        });
      },
    },
    katexOptions: { throwOnError: false },
  });

  const baseEditor = new Editor({
    element: host,
    injectCSS: false,
    extensions: [
      StarterKit,
      Markdown,
      mathematics,
      Placeholder.configure({
        placeholder: () => dynamicPlaceholder,
      }),
    ],
    content: initialValue,
    contentType: "markdown",
    autofocus: false,
    editorProps: {
      attributes: {
        class: "tiptap-editor",
        role: "textbox",
        "aria-multiline": "true",
      },
      handleDOMEvents: {
        compositionstart: beginComposition,
        compositionupdate: beginComposition,
        compositionend: () => {
          if (compositionEndTimer !== null) {
            window.clearTimeout(compositionEndTimer);
          }
          compositionEndTimer = window.setTimeout(() => {
            compositionEndTimer = null;
            compositionActive = false;
            flushMarkdownInput();
            onChange?.();
          }, 30);
          return false;
        },
      },
      handleTextInput: (view, from, to, text) => {
        if (compositionActive || (text !== " " && text !== "\u00a0")) {
          return false;
        }
        return insertSpaceAndExitMarks(view, from, to);
      },
      handleKeyDown: (view, event) => {
        if (
          compositionActive ||
          event.isComposing ||
          view.composing ||
          event.keyCode === 229
        ) {
          return false;
        }
        if (
          event.key === " " &&
          !event.ctrlKey &&
          !event.metaKey &&
          !event.altKey
        ) {
          const { from, to } = view.state.selection;
          if (insertSpaceAndExitMarks(view, from, to)) return true;
        }
        if (event.key === "Escape" && view.state.selection.empty) {
          const activeMarks =
            view.state.storedMarks ?? view.state.selection.$from.marks();
          if (activeMarks.length > 0) {
            view.dispatch(view.state.tr.setStoredMarks([]));
            return true;
          }
        }
        if (event.key === "Escape" && onCancel) {
          onCancel();
          return true;
        }
        if (event.key === "Escape" && onEscape) {
          if (onEscape() === true) {
            return true;
          }
        }
        if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "z") {
          skipNormalization = true;
          window.setTimeout(() => {
            skipNormalization = false;
          }, 0);
        }
        return false;
      },
    },
  });

  editor = Object.assign(baseEditor, {
    setPlaceholder(nextText: string): void {
      if (dynamicPlaceholder === nextText) return;
      dynamicPlaceholder = nextText;
      if (!editor.isDestroyed) {
        editor.view.dispatch(editor.state.tr);
      }
    },
  });

  editor.on("update", ({ transaction }) => {
    if (!transaction.docChanged) return;
    if (!normalizing) {
      hasPendingInput = true;
      flushMarkdownInput();
    }
    onChange?.();
  });
  editor.on("destroy", () => {
    if (compositionEndTimer !== null) {
      window.clearTimeout(compositionEndTimer);
    }
  });
  host.style.setProperty("--editor-min-height", minHeight);
  host.addEventListener(
    "keydown",
    (event) => {
      if (
        event.key !== "Enter" ||
        event.shiftKey ||
        event.isComposing ||
        event.keyCode === 229 ||
        compositionActive ||
        editor.view.composing
      ) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      if ((event.ctrlKey || event.metaKey) && onModSubmit) {
        onModSubmit();
        return;
      }
      onSubmit?.();
    },
    true,
  );

  markdownEditors.set(host, editor);
  return editor;
}

export function getMarkdownEditor(
  host: HTMLElement,
): PromptMarkdownEditor | undefined {
  return markdownEditors.get(host);
}

export function destroyMarkdownEditor(host: HTMLElement): void {
  markdownEditors.get(host)?.destroy();
  markdownEditors.delete(host);
}
