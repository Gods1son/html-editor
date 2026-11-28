import type { ElementTarget, HtmlPatch } from "./core.js";

export interface HtmlEditorChange {
  html: string;
  patches: HtmlPatch[];
  revision: number;
  reason: "text" | "text-style" | "style" | "duplicate" | "delete" | "table" | "undo" | "redo" | string;
}

export interface SelectionSnapshot {
  key: string;
  element: Element;
  target: ElementTarget;
  selector: string;
  textContent: string;
  [key: string]: unknown;
}

export type HtmlEditorFitMode = "none" | "width" | "contain";

export interface HtmlEditorFitChange {
  mode: HtmlEditorFitMode;
  scale: number;
}

export interface HtmlEditor {
  readonly ready: Promise<void>;
  readonly revision: number;
  readonly canUndo: boolean;
  readonly canRedo: boolean;
  readonly readonly: boolean;
  readonly fitMode: HtmlEditorFitMode;
  readonly scale: number;
  getHtml(): string;
  setHtml(html: string, options?: { baseUrl?: string }): Promise<void>;
  setReadonly(readonly: boolean): boolean;
  setFitMode(mode: HtmlEditorFitMode | boolean): HtmlEditorFitMode;
  refreshFit(): number;
  undo(): Promise<boolean>;
  redo(): Promise<boolean>;
  flush(): Promise<string>;
  /**
   * Applies inline styles to the selected element (or `element`, which must live in the
   * preview document). An empty value removes the property. Recorded in history, written
   * back to the source, and reported through `onChange` / `onSelectionChange`.
   * Returns `false` when read-only, nothing is selected, or the patch is rejected.
   */
  applyStyleOperations(
    operations: Array<{ property: string; value: string }>,
    element?: Element,
  ): boolean;
  /**
   * Changes attributes of the selected element (or `element`, which must live in the preview
   * document). Only `src` and `alt` on `<img>` are accepted; `src` must be an https URL or a
   * same-origin absolute path. Recorded in history and reported through `onChange`.
   * Returns `false` when read-only, nothing is selected, or the patch is rejected.
   */
  applyAttributeOperations(
    operations: Array<{ name: "src" | "alt"; value: string }>,
    element?: Element,
  ): boolean;
  destroy(): void;
}

export interface HtmlEditorRuntimeOptions {
  iframe: HTMLIFrameElement;
  html?: string;
  baseUrl?: string;
  allowScripts?: boolean;
  readonly?: boolean;
  fit?: HtmlEditorFitMode | boolean;
  historyLimit?: number;
  onChange?(change: HtmlEditorChange): void | Promise<void>;
  onError?(error: Error): void;
  onSelectionChange?(selection: SelectionSnapshot | null): void;
  onFitChange?(change: HtmlEditorFitChange): void;
  uiFactory?(context: {
    document: Document;
    runtimeId: string;
    callbacks: Record<string, (...args: any[]) => void>;
  }): { destroy(): void; [key: string]: unknown } | null;
}

export function createHtmlEditorRuntime(options: HtmlEditorRuntimeOptions): HtmlEditor;
