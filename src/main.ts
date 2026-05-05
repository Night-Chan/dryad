import { EditorState, Compartment } from "@codemirror/state";
import { EditorView, ViewPlugin, Decoration, DecorationSet, WidgetType } from "@codemirror/view";
import { markdown } from "@codemirror/lang-markdown";
import { syntaxHighlighting, HighlightStyle, syntaxTree } from "@codemirror/language";
import { tags as t } from "@lezer/highlight";
import { vim, getCM } from "@replit/codemirror-vim";
import {
  search, SearchQuery, setSearchQuery, getSearchQuery,
  findNext as cmFindNext, findPrevious as cmFindPrevious,
  replaceNext as cmReplaceNext, replaceAll as cmReplaceAll
} from "@codemirror/search";
import { marked } from "marked";
import DOMPurify from "dompurify";
import katex from "katex";
import "katex/dist/katex.min.css";
import asciimath2latex from "asciimath-to-latex";
import { openUrl } from "@tauri-apps/plugin-opener";
import { readImage, readText } from "@tauri-apps/plugin-clipboard-manager";
import { open, save } from "@tauri-apps/plugin-dialog";
import { readTextFile, writeTextFile, readFile, writeFile, mkdir, exists } from "@tauri-apps/plugin-fs";
import { appLocalDataDir, join, dirname } from "@tauri-apps/api/path";
import { Menu, MenuItem, PredefinedMenuItem, Submenu } from "@tauri-apps/api/menu";
import { convertFileSrc } from "@tauri-apps/api/core";
import { WebviewWindow } from "@tauri-apps/api/webviewWindow";

const dryadHighlightStyle = HighlightStyle.define([
  { tag: t.heading1, class: "cm-heading cm-heading1" },
  { tag: t.heading2, class: "cm-heading cm-heading2" },
  { tag: t.heading3, class: "cm-heading cm-heading3" },
  { tag: t.heading4, class: "cm-heading cm-heading4" },
  { tag: t.heading5, class: "cm-heading cm-heading5" },
  { tag: t.heading6, class: "cm-heading cm-heading6" },
  { tag: t.strong, class: "cm-strong" },
  { tag: t.emphasis, class: "cm-em" },
  { tag: t.link, class: "cm-link" },
  { tag: t.url, class: "cm-link" },
  { tag: t.monospace, class: "cm-inlineCode" },
  { tag: t.comment, color: "#888", fontStyle: "italic" }
]);

let editorView: EditorView | null = null;
const vimCompartment = new Compartment();

// =============================================
// Doc registry (multi-tab model)
// =============================================
interface Doc {
  id: string;
  path: string | null;
  lastSavedContent: string;
  state: EditorState;
  // Set when a tab was spawned by clicking a missing [[wiki-link]]; on first save we
  // patch the source doc's link to point at the new file's relative path.
  wikiOrigin?: { sourceDocId: string; wikiText: string };
}
const docs: Doc[] = [];
let activeDocId: string | null = null;

function genDocId(): string {
  return Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
}

function activeDoc(): Doc | null {
  if (!activeDocId) return null;
  return docs.find(d => d.id === activeDocId) ?? null;
}

// =============================================
// Splash texts: editable .md file in the local data dir, split by `|`.
// First-ever boot picks entry[0]; later boots pick at random.
// =============================================
const DEFAULT_SPLASH_TEXTS = [
  "**hey!** `Welcome to Dryad`",
  "==use ctrl-e to highlight :)==",
  "[check out Faerie as well!]"
].join(" | ") + "\n";

async function getSplashTextsPath(): Promise<string> {
  const dir = baseDir || await appLocalDataDir();
  return await join(dir, "splash-texts.md");
}

async function loadSplashTexts(): Promise<string[]> {
  try {
    const path = await getSplashTextsPath();
    let raw: string;
    if (await exists(path)) {
      raw = await readTextFile(path);
    } else {
      raw = DEFAULT_SPLASH_TEXTS;
      try { await writeTextFile(path, raw); } catch (e) { console.warn("Couldn't seed splash-texts.md:", e); }
    }
    return raw.split("|").map(s => s.trim()).filter(Boolean);
  } catch (e) {
    console.warn("loadSplashTexts failed, using defaults:", e);
    return DEFAULT_SPLASH_TEXTS.split("|").map(s => s.trim()).filter(Boolean);
  }
}

// Render splash text exactly like the editor's live-preview mode (cursor on the line):
// syntax markers are shown faint (dryad-syntax-mark), inner text uses the same CSS
// classes as the CodeMirror decorations.
//
//   **bold**      → ** (faint) + cm-strong + ** (faint)
//   `code`        → ` (faint)  + cm-inlineCode + ` (faint)
//   _italic_      → _ (faint)  + dryad-under-em + _ (faint)
//   *italic*      → * (faint)  + dryad-ast-em   + * (faint)
//   [text]        → [ (faint)  + cm-link         + ] (faint)
//   ==highlight== → inner text shown plain, == markers suppressed entirely
function renderEditorInline(raw: string): string {
  function esc(s: string): string {
    return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  }
  const sm = (ch: string) => `<span class="dryad-syntax-mark">${esc(ch)}</span>`;

  // Each alternative captures its own delimiters + inner content.
  // Groups: (1)(2)(3)=highlight | (4)(5)(6)=bold | (7)(8)(9)=code
  //         (10)(11)(12)=_italic_ | (13)(14)(15)=*italic* | bare [16]
  const RE = /(==)([^=\n]+?)(==)|(\*\*)([^*\n]+?)(\*\*)|(`)((?:[^`\n])*?)(`)|(_)([^_\n]+?)(_)|(\*)([^*\n]+?)(\*)|\[([^\]\n]+)\](?!\()/g;

  let result = "";
  let lastIndex = 0;
  let m: RegExpExecArray | null;
  RE.lastIndex = 0;
  while ((m = RE.exec(raw)) !== null) {
    result += esc(raw.slice(lastIndex, m.index));
    lastIndex = m.index + m[0].length;
    if (m[1] !== undefined) {
      // ==highlight== → plain inner text, no markers, no highlight box
      result += esc(m[2]);
    } else if (m[4] !== undefined) {
      result += sm("**") + `<span class="cm-strong">${esc(m[5])}</span>` + sm("**");
    } else if (m[7] !== undefined) {
      result += sm("`") + `<span class="cm-inlineCode">${esc(m[8])}</span>` + sm("`");
    } else if (m[10] !== undefined) {
      result += sm("_") + `<span class="dryad-under-em">${esc(m[11])}</span>` + sm("_");
    } else if (m[13] !== undefined) {
      result += sm("*") + `<span class="dryad-ast-em">${esc(m[14])}</span>` + sm("*");
    } else if (m[16] !== undefined) {
      // bare [text] (no url) → link-style: italic + link color
      result += sm("[") + `<span class="cm-link">${esc(m[16])}</span>` + sm("]");
    }
  }
  result += esc(raw.slice(lastIndex));
  return result;
}

function parseSplashText(src: string): string {
  const trimmed = src.trim();
  if (!trimmed) return "";
  return `<p class="dryad-splash-line">${renderEditorInline(trimmed)}</p>`;
}

// Splash overlay - shown only on first launch, dismissed on click
async function showSplashOverlay() {
  const wrapper = document.getElementById("editor-wrapper");
  if (!wrapper) return;

  const entries = await loadSplashTexts();
  const isFirstBoot = !localStorage.getItem("dryad-splash-first-shown");
  let chosen: string;
  if (entries.length === 0) {
    chosen = "";
  } else if (isFirstBoot) {
    chosen = entries[0];
    localStorage.setItem("dryad-splash-first-shown", "1");
  } else {
    chosen = entries[Math.floor(Math.random() * entries.length)];
  }

  const splash = document.createElement("div");
  splash.className = "dryad-splash-overlay";

  const top = document.createElement("div");
  top.className = "dryad-splash-rendered";
  top.innerHTML = parseSplashText(chosen);

  const bottom = document.createElement("p");
  bottom.className = "dryad-splash-cta";
  bottom.innerHTML = '<span class="dryad-syntax-mark">_</span><span class="dryad-under-em">start typing...</span><span class="dryad-syntax-mark">_</span>';

  splash.appendChild(top);
  splash.appendChild(bottom);
  wrapper.appendChild(splash);
  const dismiss = () => {
    splash.remove();
    editorView?.focus();
  };
  splash.addEventListener("click", dismiss);
  // Also dismiss on any keypress
  const keyDismiss = () => { dismiss(); document.removeEventListener("keydown", keyDismiss); };
  document.addEventListener("keydown", keyDismiss);
}

// Custom Zed-like Markdown Formatter Plugin
const astEmDeco = Decoration.mark({ class: "dryad-ast-em" });
const underEmDeco = Decoration.mark({ class: "dryad-under-em" });
const markDeco = Decoration.mark({ class: "dryad-syntax-mark" });
const highlightInnerDeco = Decoration.mark({ class: "dryad-highlight" });

// Inline image rendering in the editor: replace ![alt](src) and <img src=...> with a widget so
// pasted data URIs don't dump a wall of base64. Source becomes visible when the cursor is on
// that line, mirroring the highlight-marker "live preview" pattern.
class ImageWidget extends WidgetType {
  constructor(public src: string, public alt: string, public width: number | null) { super(); }
  eq(other: ImageWidget) {
    return other instanceof ImageWidget
      && this.src === other.src
      && this.alt === other.alt
      && this.width === other.width;
  }
  toDOM() {
    const frame = document.createElement("span");
    frame.className = "dryad-image-frame editor-image-frame";

    const img = document.createElement("img");
    img.src = this.src;
    if (this.alt) img.alt = this.alt;
    if (this.width) img.style.width = `${this.width}px`;
    img.className = "dryad-editor-image";
    img.draggable = false;
    frame.appendChild(img);

    for (const corner of ["nw", "ne", "sw", "se"]) {
      const handle = document.createElement("span");
      handle.className = `dryad-resize-handle dryad-resize-${corner}`;
      // stopPropagation so CodeMirror doesn't treat the drag as a text selection.
      handle.addEventListener("mousedown", (e) => {
        e.stopPropagation();
        startImageResize(e, img, frame, corner);
      });
      frame.appendChild(handle);
    }
    return frame;
  }
  ignoreEvent() { return false; }
}

const IMG_MD_RE  = /!\[([^\]\n]*)\]\(([^)\n]+)\)/g;
const IMG_HTML_RE = /<img\b[^>]*src=["']([^"']+)["'][^>]*>/gi;

const editorImageRenderer = ViewPlugin.fromClass(class {
  decorations: DecorationSet;
  constructor(view: EditorView) { this.decorations = this.buildDeco(view); }
  update(update: any) {
    if (update.docChanged || update.viewportChanged || update.selectionSet) {
      this.decorations = this.buildDeco(update.view);
    }
  }
  buildDeco(view: EditorView): DecorationSet {
    const ranges: { from: number; to: number; deco: Decoration }[] = [];
    // Scan the full doc, not view.visibleRanges, so very long data URIs (which can
    // exceed the visible viewport on a single line) are still matched as one unit.
    const text = view.state.doc.toString();

    IMG_MD_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = IMG_MD_RE.exec(text)) !== null) {
      const start = m.index;
      const end = start + m[0].length;
      ranges.push({
        from: start, to: end,
        deco: Decoration.replace({ widget: new ImageWidget(m[2], m[1], null) })
      });
    }

    IMG_HTML_RE.lastIndex = 0;
    while ((m = IMG_HTML_RE.exec(text)) !== null) {
      const start = m.index;
      const end = start + m[0].length;
      const tag = m[0];
      const widthM = tag.match(/width=["']?(\d+)["']?/i);
      const altM = tag.match(/alt=["']([^"']*)["']/i);
      ranges.push({
        from: start, to: end,
        deco: Decoration.replace({
          widget: new ImageWidget(m[1], altM?.[1] ?? "", widthM ? parseInt(widthM[1]) : null)
        })
      });
    }
    ranges.sort((a, b) => a.from - b.from || a.to - b.to);
    return Decoration.set(ranges.map(r => r.deco.range(r.from, r.to)), true);
  }
}, {
  decorations: v => v.decorations,
  // Make image ranges atomic so cursor jumps over them and Backspace deletes the
  // whole !\[..\](..) range as a single unit.
  provide: plugin => EditorView.atomicRanges.of(view =>
    view.plugin(plugin)?.decorations || Decoration.none
  )
});

// Wiki-link [[note]] or [[note|display]] — Obsidian-style live preview.
// Cursor on the link's line: source is visible, inner text styled (stub = accent color).
// Cursor off the line: replace with widget showing display text (or domain for URL no-display).
const WIKI_LINK_RE = /\[\[([^\]|\n]+)(?:\|([^\]\n]+))?\]\]/g;
const wikiLinkInnerDeco = Decoration.mark({ class: "dryad-wiki-link" });
const wikiLinkInnerStubDeco = Decoration.mark({ class: "dryad-wiki-link stub" });

class WikiLinkWidget extends WidgetType {
  constructor(public visibleText: string, public isStub: boolean, public target: string) { super(); }
  eq(other: WikiLinkWidget) {
    return other instanceof WikiLinkWidget
      && this.visibleText === other.visibleText
      && this.isStub === other.isStub
      && this.target === other.target;
  }
  toDOM() {
    const span = document.createElement("span");
    span.className = "dryad-wiki-link dryad-wiki-widget" + (this.isStub ? " stub" : "");
    span.textContent = this.visibleText;
    span.dataset.target = this.target;
    return span;
  }
  ignoreEvent() { return false; }
}

const wikiLinkLivePreview = ViewPlugin.fromClass(class {
  decorations: DecorationSet;
  constructor(view: EditorView) { this.decorations = this.buildDeco(view); }
  update(update: any) {
    if (update.docChanged || update.viewportChanged || update.selectionSet) {
      this.decorations = this.buildDeco(update.view);
    }
  }
  buildDeco(view: EditorView): DecorationSet {
    const ranges: { from: number; to: number; deco: Decoration }[] = [];
    const cursorLine = view.state.doc.lineAt(view.state.selection.main.head).number;
    const text = view.state.doc.toString();

    WIKI_LINK_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = WIKI_LINK_RE.exec(text)) !== null) {
      const start = m.index;
      const end = start + m[0].length;
      const matchLine = view.state.doc.lineAt(start).number;

      const target = m[1].trim();
      const display = m[2]?.trim();
      const isUrl = /^https?:\/\//i.test(target);
      const hasPath = !isUrl && /[/\\.]/.test(target);
      const isStub = !isUrl && !hasPath;

      if (matchLine === cursorLine) {
        // Show source so user can edit; style inner text (stub = accent color).
        ranges.push({ from: start, to: start + 2, deco: markDeco });
        ranges.push({
          from: start + 2, to: end - 2,
          deco: isStub ? wikiLinkInnerStubDeco : wikiLinkInnerDeco
        });
        ranges.push({ from: end - 2, to: end, deco: markDeco });
      } else {
        // Replace with widget showing the rendered display/domain.
        let visibleText: string;
        if (isUrl && !display) {
          try { visibleText = new URL(target).hostname || target; }
          catch { visibleText = target; }
        } else {
          visibleText = display ?? target;
        }
        ranges.push({
          from: start, to: end,
          deco: Decoration.replace({
            widget: new WikiLinkWidget(visibleText, isStub, target)
          })
        });
      }
    }
    ranges.sort((a, b) => a.from - b.from || a.to - b.to);
    return Decoration.set(ranges.map(r => r.deco.range(r.from, r.to)), true);
  }
}, { decorations: v => v.decorations });

// $$math$$ inline rendering — KaTeX-backed live preview, mirrors the highlight pattern.
// On the cursor's line, source is shown with markers; off-line, replaced with rendered widget.
// Surrounding **/* (markdown bold/italic) are detected and applied via \mathbf{} / \mathit{}.
const MATH_RE = /\$\$([^$\n]+?)\$\$/g;
const mathInnerDeco = Decoration.mark({ class: "dryad-math-inner" });

let mathSyntax: "latex" | "asciimath" =
  (localStorage.getItem("dryad-math-syntax") === "asciimath") ? "asciimath" : "latex";

class MathWidget extends WidgetType {
  constructor(
    public src: string,
    public bold: boolean,
    public italic: boolean,
    public syntax: "latex" | "asciimath"
  ) { super(); }
  eq(other: MathWidget) {
    return other instanceof MathWidget
      && this.src === other.src
      && this.bold === other.bold
      && this.italic === other.italic
      && this.syntax === other.syntax;
  }
  toDOM() {
    const span = document.createElement("span");
    span.className = "dryad-math-rendered"
      + (this.bold ? " bold" : "")
      + (this.italic ? " italic" : "");
    let latex = this.src;
    if (this.syntax === "asciimath") {
      try { latex = asciimath2latex(latex); }
      catch { /* fall through with original; KaTeX will surface the error */ }
    }
    if (this.bold && this.italic) latex = `\\mathbf{\\mathit{${latex}}}`;
    else if (this.bold) latex = `\\mathbf{${latex}}`;
    else if (this.italic) latex = `\\mathit{${latex}}`;
    try {
      katex.render(latex, span, { throwOnError: false, displayMode: false, output: "html" });
    } catch {
      span.textContent = `$$${this.src}$$`;
      span.classList.add("error");
    }
    return span;
  }
  ignoreEvent() { return false; }
}

const mathLivePreview = ViewPlugin.fromClass(class {
  decorations: DecorationSet;
  constructor(view: EditorView) { this.decorations = this.buildDeco(view); }
  update(update: any) {
    if (update.docChanged || update.viewportChanged || update.selectionSet) {
      this.decorations = this.buildDeco(update.view);
    }
  }
  buildDeco(view: EditorView): DecorationSet {
    const ranges: { from: number; to: number; deco: Decoration }[] = [];
    const cursorLine = view.state.doc.lineAt(view.state.selection.main.head).number;
    const text = view.state.doc.toString();

    MATH_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = MATH_RE.exec(text)) !== null) {
      const start = m.index;
      const end = start + m[0].length;
      const matchLine = view.state.doc.lineAt(start).number;
      const inner = m[1];

      // Count consecutive `*` immediately surrounding the $$...$$ to detect markdown
      // bold/italic. ** = bold, * = italic, *** = both.
      let bStars = 0;
      while (start - bStars - 1 >= 0 && text[start - bStars - 1] === "*") bStars++;
      let aStars = 0;
      while (end + aStars < text.length && text[end + aStars] === "*") aStars++;
      const bold = bStars >= 2 && aStars >= 2;
      const italic = (bStars % 2 === 1) && (aStars % 2 === 1);

      if (matchLine === cursorLine) {
        ranges.push({ from: start, to: start + 2, deco: markDeco });
        ranges.push({ from: start + 2, to: end - 2, deco: mathInnerDeco });
        ranges.push({ from: end - 2, to: end, deco: markDeco });
      } else {
        ranges.push({
          from: start, to: end,
          deco: Decoration.replace({
            widget: new MathWidget(inner, bold, italic, mathSyntax)
          })
        });
      }
    }
    ranges.sort((a, b) => a.from - b.from || a.to - b.to);
    return Decoration.set(ranges.map(r => r.deco.range(r.from, r.to)), true);
  }
}, { decorations: v => v.decorations });

function refreshAllMathDecorations() {
  if (!editorView) return;
  // Re-running buildDeco requires a view update; reasserting the selection triggers
  // selectionSet without changing anything else.
  editorView.dispatch({ selection: editorView.state.selection });
}

// Focus mode: dim everything outside the active sentence or paragraph. State lives in
// module-level vars so the ViewPlugin's buildDeco can read them; toggling the mode or
// granularity dispatches a no-op selection so the plugin re-runs.
let focusModeOn: boolean = localStorage.getItem("dryad-focus-mode") === "true";
let focusGranularity: "sentence" | "paragraph" =
  localStorage.getItem("dryad-focus-granularity") === "paragraph" ? "paragraph" : "sentence";

const focusDimDeco = Decoration.mark({ class: "dryad-focus-dim" });

const focusModeStyler = ViewPlugin.fromClass(class {
  decorations: DecorationSet;
  constructor(view: EditorView) { this.decorations = this.buildDeco(view); }
  update(update: any) {
    if (update.docChanged || update.viewportChanged || update.selectionSet) {
      this.decorations = this.buildDeco(update.view);
    }
  }
  buildDeco(view: EditorView): DecorationSet {
    if (!focusModeOn) return Decoration.none;
    const docLen = view.state.doc.length;
    if (docLen === 0) return Decoration.none;
    const head = view.state.selection.main.head;
    const docText = view.state.doc.toString();

    let activeStart = 0;
    let activeEnd = docLen;

    if (focusGranularity === "paragraph") {
      // Paragraph = run of consecutive non-blank lines around the caret.
      const cur = view.state.doc.lineAt(head).number;
      let s = cur;
      while (s > 1 && view.state.doc.line(s - 1).text.trim() !== "") s--;
      let e = cur;
      const lastLine = view.state.doc.lines;
      while (e < lastLine && view.state.doc.line(e + 1).text.trim() !== "") e++;
      activeStart = view.state.doc.line(s).from;
      activeEnd = view.state.doc.line(e).to;
    } else {
      // Sentence — terminate on .!? or newline. Walk back/forward from caret.
      let s = head;
      while (s > 0) {
        const ch = docText[s - 1];
        if (ch === "." || ch === "!" || ch === "?" || ch === "\n") break;
        s--;
      }
      while (s < docLen && /[ \t]/.test(docText[s])) s++;
      let e = head;
      while (e < docLen) {
        const ch = docText[e];
        e++;
        if (ch === "." || ch === "!" || ch === "?" || ch === "\n") break;
      }
      activeStart = s;
      activeEnd = e;
    }

    const ranges: any[] = [];
    if (activeStart > 0) ranges.push(focusDimDeco.range(0, activeStart));
    if (activeEnd < docLen) ranges.push(focusDimDeco.range(activeEnd, docLen));
    return Decoration.set(ranges, true);
  }
}, { decorations: v => v.decorations });

function refreshFocusDecorations() {
  if (!editorView) return;
  editorView.dispatch({ selection: editorView.state.selection });
}

function setFocusMode(on: boolean) {
  focusModeOn = on;
  localStorage.setItem("dryad-focus-mode", String(on));
  const btn = document.getElementById("btn-toggle-focus");
  if (on) btn?.classList.add("active");
  else btn?.classList.remove("active");
  refreshFocusDecorations();
}

function setFocusGranularity(g: "sentence" | "paragraph") {
  focusGranularity = g;
  localStorage.setItem("dryad-focus-granularity", g);
  refreshFocusDecorations();
}

// Typewriter mode: keep the caret centered vertically. Works by adjusting scrollTop
// after each selection or doc change so the cursor's Y position lands on the viewport
// midline. Toggle via a body class so other modules (e.g. preview) can opt out.
let typewriterModeOn: boolean = localStorage.getItem("dryad-typewriter-mode") === "true";

function applyTypewriterScroll() {
  if (!typewriterModeOn || !editorView) return;
  const view = editorView;
  const head = view.state.selection.main.head;
  const coords = view.coordsAtPos(head);
  if (!coords) return;
  const scroller = view.scrollDOM;
  const rect = scroller.getBoundingClientRect();
  const target = rect.top + rect.height / 2;
  const delta = coords.top - target;
  if (Math.abs(delta) > 1) {
    scroller.scrollTop += delta;
  }
}

function setTypewriterMode(on: boolean) {
  typewriterModeOn = on;
  localStorage.setItem("dryad-typewriter-mode", String(on));
  const btn = document.getElementById("btn-toggle-typewriter");
  if (on) {
    btn?.classList.add("active");
    document.body.classList.add("typewriter-mode");
    applyTypewriterScroll();
  } else {
    btn?.classList.remove("active");
    document.body.classList.remove("typewriter-mode");
  }
}

// Sidebar statistics — recomputed on doc/selection change. Read-time uses the
// configurable WPM (`dryad-reading-wpm`) so users can tune it for their pace.
const DEFAULT_READING_WPM = 200;
function getReadingWpm(): number {
  const raw = parseInt(localStorage.getItem("dryad-reading-wpm") || "");
  if (Number.isFinite(raw) && raw > 0) return raw;
  return DEFAULT_READING_WPM;
}
function setReadingWpm(wpm: number) {
  if (!Number.isFinite(wpm) || wpm <= 0) return;
  localStorage.setItem("dryad-reading-wpm", String(Math.round(wpm)));
  if (editorView) updateSidebarStats(editorView.state);
}

function formatReadTime(words: number, wpm: number): string {
  if (words === 0) return "0 min";
  const totalMinutes = words / wpm;
  if (totalMinutes < 1) {
    const seconds = Math.max(1, Math.round(totalMinutes * 60));
    return `${seconds}s`;
  }
  const minutes = Math.round(totalMinutes);
  return `${minutes} min`;
}

function updateSidebarStats(state: EditorState) {
  const docText = state.doc.toString();
  const head = state.selection.main.head;
  const line = state.doc.lineAt(head);
  const lineEl = document.getElementById("stat-line");
  const colEl = document.getElementById("stat-col");
  const wordsEl = document.getElementById("stat-words");
  const charsEl = document.getElementById("stat-chars");
  const rtEl = document.getElementById("stat-readtime");
  if (lineEl) lineEl.textContent = String(line.number);
  if (colEl) colEl.textContent = String(head - line.from + 1);
  if (charsEl) charsEl.textContent = String(docText.length);
  // Whitespace-split word count, ignoring empty strings produced by leading/trailing space.
  const wordCount = docText.trim() === "" ? 0 : docText.trim().split(/\s+/).length;
  if (wordsEl) wordsEl.textContent = String(wordCount);
  if (rtEl) rtEl.textContent = formatReadTime(wordCount, getReadingWpm());
}

// Editor link click: plain left-click follows. Hold any modifier (Alt/Ctrl/Cmd/Shift) to
// fall through to CodeMirror so you can place the cursor or use multi-cursor.
function followWikiTarget(target: string) {
  const isUrl = /^https?:\/\//i.test(target);
  if (isUrl) {
    followLink(target);
  } else {
    const path = /\.[a-zA-Z]+$/.test(target) ? target : `${target}.md`;
    const sourceId = activeDocId;
    followLink(path, sourceId ? { sourceDocId: sourceId, wikiText: target } : undefined);
  }
}

const editorLinkClickHandler = EditorView.domEventHandlers({
  click(event: MouseEvent, view: EditorView) {
    if (event.button !== 0) return false;
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return false;

    // Widget mode: cursor was off the line, the link is rendered as a span.
    // posAtCoords lands at the start of the source range and trips the bracket
    // exclusion — detect the DOM target directly so the first click follows.
    const targetEl = event.target as HTMLElement | null;
    const widget = targetEl?.closest(".dryad-wiki-widget") as HTMLElement | null;
    if (widget) {
      const wikiTarget = widget.dataset.target;
      if (wikiTarget) {
        event.preventDefault();
        followWikiTarget(wikiTarget);
        return true;
      }
    }

    const pos = view.posAtCoords({ x: event.clientX, y: event.clientY });
    if (pos == null) return false;
    const line = view.state.doc.lineAt(pos);
    const offsetInLine = pos - line.from;
    const lineText = line.text;

    const wikiRe = /\[\[([^\]|\n]+)(?:\|([^\]\n]+))?\]\]/g;
    let m: RegExpExecArray | null;
    while ((m = wikiRe.exec(lineText)) !== null) {
      const s = m.index, e = s + m[0].length;
      // Only the inner text (between [[ and ]]) is clickable. The brackets
      // themselves fall through to CodeMirror so the user can place the cursor.
      if (offsetInLine > s + 1 && offsetInLine < e - 1) {
        event.preventDefault();
        const target = m[1].trim();
        const isUrl = /^https?:\/\//i.test(target);
        if (isUrl) {
          followLink(target);
        } else {
          const path = /\.[a-zA-Z]+$/.test(target) ? target : `${target}.md`;
          const sourceId = activeDocId;
          followLink(path, sourceId ? { sourceDocId: sourceId, wikiText: target } : undefined);
        }
        return true;
      }
    }

    const mdRe = /\[([^\]]*)\]\(([^)]+)\)/g;
    while ((m = mdRe.exec(lineText)) !== null) {
      const s = m.index, e = s + m[0].length;
      if (offsetInLine >= s && offsetInLine <= e) {
        event.preventDefault();
        followLink(m[2]);
        return true;
      }
    }
    return false;
  }
});

// Highlight ==text== via regex over visible ranges (markdown lang doesn't parse this).
// Markers hide when cursor isn't on the same line; show (dimmed) when it is.
const HIGHLIGHT_RE = /(?<!=)==(?!=)([^=\n]+?)==(?!=)/g;
const hideMarkDeco = Decoration.replace({});
const dryadHighlightStyler = ViewPlugin.fromClass(class {
  decorations: DecorationSet;
  constructor(view: EditorView) { this.decorations = this.buildDeco(view); }
  update(update: any) {
    if (update.docChanged || update.viewportChanged || update.selectionSet) {
      this.decorations = this.buildDeco(update.view);
    }
  }
  buildDeco(view: EditorView): DecorationSet {
    const ranges: { from: number; to: number; deco: Decoration }[] = [];
    const cursorLine = view.state.doc.lineAt(view.state.selection.main.head).number;
    for (const { from, to } of view.visibleRanges) {
      const text = view.state.sliceDoc(from, to);
      HIGHLIGHT_RE.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = HIGHLIGHT_RE.exec(text)) !== null) {
        const start = from + m.index;
        const end = start + m[0].length;
        const innerStart = start + 2;
        const innerEnd = end - 2;
        const matchLine = view.state.doc.lineAt(start).number;
        const showMarkers = matchLine === cursorLine;
        const markerDeco = showMarkers ? markDeco : hideMarkDeco;
        ranges.push({ from: start, to: innerStart, deco: markerDeco });
        ranges.push({ from: innerStart, to: innerEnd, deco: highlightInnerDeco });
        ranges.push({ from: innerEnd, to: end, deco: markerDeco });
      }
    }
    ranges.sort((a, b) => a.from - b.from || a.to - b.to);
    return Decoration.set(ranges.map(r => r.deco.range(r.from, r.to)), true);
  }
}, { decorations: v => v.decorations });

const dryadMarkdownStyler = ViewPlugin.fromClass(class {
  decorations: DecorationSet;
  constructor(view: EditorView) { this.decorations = this.buildDeco(view); }
  update(update: any) {
    if (update.docChanged || update.viewportChanged || update.syntaxTreeAvailable) {
      this.decorations = this.buildDeco(update.view);
    }
  }
  buildDeco(view: EditorView) {
    const decos: {from: number, to: number, deco: Decoration}[] = [];
    for (let {from, to} of view.visibleRanges) {
      syntaxTree(view.state).iterate({
        from, to,
        enter(node) {
          if (node.name === "Emphasis") {
            const text = view.state.sliceDoc(node.from, node.from + 1);
            if (text === "*") decos.push({from: node.from, to: node.to, deco: astEmDeco});
            else if (text === "_") decos.push({from: node.from, to: node.to, deco: underEmDeco});
          }
          if (node.name === "EmphasisMark" || node.name === "StrongEmphasisMark") {
            decos.push({from: node.from, to: node.to, deco: markDeco});
          }
        }
      });
    }
    decos.sort((a, b) => a.from - b.from || a.to - b.to);
    return Decoration.set(decos.map(d => d.deco.range(d.from, d.to)), true);
  }
}, { decorations: v => v.decorations });

const headerAutoSpacer = EditorState.transactionFilter.of(tr => {
  if (tr.docChanged && tr.isUserEvent("input.type")) {
    let changed = false;
    let changes: any[] = [];
    // Fall back to the starting selection rather than 0 — `|| 0` would yank
    // the caret to doc start on rare transactions where tr.selection is unset.
    let newAnchor = tr.selection?.main.anchor ?? tr.startState.selection.main.head;

    tr.changes.iterChanges((fromA, toA, _fromB, toB, inserted) => {
      const text = inserted.toString();
      const lineText = tr.startState.doc.lineAt(fromA).text;
      const textBefore = lineText.slice(0, fromA - tr.startState.doc.lineAt(fromA).from);
      const charAfter = tr.startState.doc.sliceString(fromA, fromA + 1);

      if (text === "#") {
        if (textBefore === "" || /^#+$/.test(textBefore)) {
          changes.push({from: fromA, to: toA, insert: "# "});
          changed = true;
          if (newAnchor === toB) newAnchor = fromA + 2; 
        } else if (/^#+ $/.test(textBefore)) {
          changes.push({from: fromA - 1, to: toA, insert: "# "});
          changed = true;
          if (newAnchor === toB) newAnchor = fromA + 1;
        }
      } else if (text === " ") {
        if (/^#+ $/.test(textBefore)) {
          changes.push({from: fromA, to: toA, insert: ""});
          changed = true;
          if (newAnchor === toB) newAnchor = fromA; 
        }
      }

      // Auto-close syntax characters. Three flavors:
      //   - Openers (, [, {           → insert pair if not inside a word.
      //   - Closers ), ], }           → skip over a matching closer if it's next.
      //   - Toggles  _, `             → both: skip-over self if next, else pair up.
      const openerToCloser: Record<string, string> = { "(": ")", "[": "]", "{": "}" };
      const isCloser = text === ")" || text === "]" || text === "}";
      const isToggle = text === "_" || text === "`";

      if (text in openerToCloser) {
        const charBefore = textBefore.slice(-1);
        const isInsideWord = charBefore !== "" && /\w/.test(charBefore);
        if (!isInsideWord) {
          changes.push({from: fromA, to: toA, insert: text + openerToCloser[text]});
          changed = true;
          if (newAnchor === toB) newAnchor = fromA + 1;
        }
      } else if (isCloser) {
        if (charAfter === text) {
          // Drop the just-typed char; cursor advances over the existing one.
          changes.push({from: fromA, to: toA, insert: ""});
          changed = true;
          if (newAnchor === toB) newAnchor = fromA + 1;
        }
      } else if (isToggle) {
        if (charAfter === text) {
          changes.push({from: fromA, to: toA, insert: ""});
          changed = true;
          if (newAnchor === toB) newAnchor = fromA + 1;
        } else {
          const charBefore = textBefore.slice(-1);
          const isInsideWord = charBefore !== "" && /\w/.test(charBefore);
          if (!isInsideWord) {
            changes.push({from: fromA, to: toA, insert: text + text});
            changed = true;
            if (newAnchor === toB) newAnchor = fromA + 1;
          }
        }
      } else if (text === "$") {
        // $$math$$ pairing. First `$` pairs to `$|$` (toggle behavior). Second `$`
        // (cursor sitting between the pair) skips ahead AND auto-inserts the closing
        // `$$` so the user lands inside `$$|$$`. Third+ `$` just skip.
        const charBefore = textBefore.slice(-1);
        const charBeforeBefore = textBefore.slice(-2, -1);
        const charAfterAfter = tr.startState.doc.sliceString(fromA + 1, fromA + 2);
        const isInsideWord = charBefore !== "" && /\w/.test(charBefore);

        if (charAfter === "$") {
          // skip over the existing $
          changes.push({from: fromA, to: toA, insert: ""});
          changed = true;
          if (newAnchor === toB) newAnchor = fromA + 1;

          // We're completing `$$` (only one $ before, none ahead) → drop in closing pair.
          if (charBefore === "$" && charBeforeBefore !== "$" && charAfterAfter !== "$") {
            changes.push({from: fromA + 1, to: fromA + 1, insert: "$$"});
          }
        } else if (!isInsideWord) {
          changes.push({from: fromA, to: toA, insert: "$$"});
          changed = true;
          if (newAnchor === toB) newAnchor = fromA + 1;
        }
      }
    });

    if (changed) {
      return { changes, selection: {anchor: newAnchor} };
    }
  }
  return tr;
});

// Snippet expander: after each character insert, check if the doc immediately before the
// caret ends with any registered trigger; if so, replace the trigger with the snippet
// content. A `|` in the replacement marks where the caret should land afterwards.
const snippetExpander = EditorState.transactionFilter.of(tr => {
  if (!tr.docChanged || !tr.isUserEvent("input.type")) return tr;
  if (snippets.length === 0) return tr;

  const caret = tr.state.selection.main.head;
  if (caret <= 0) return tr;
  // Look back at most the longest trigger so we don't slice the whole doc.
  let maxLen = 0;
  for (const s of snippets) if (s.trigger.length > maxLen) maxLen = s.trigger.length;
  if (maxLen === 0) return tr;
  const window = tr.state.doc.sliceString(Math.max(0, caret - maxLen), caret);

  // Prefer the longest matching trigger so e.g. `;integral` wins over `;int`.
  let best: Snippet | null = null;
  for (const s of snippets) {
    if (!s.trigger) continue;
    if (window.endsWith(s.trigger) && (!best || s.trigger.length > best.trigger.length)) {
      best = s;
    }
  }
  if (!best) return tr;

  const triggerStart = caret - best.trigger.length;
  const caretIdx = best.replacement.indexOf("|");
  const cleanReplace = caretIdx >= 0
    ? best.replacement.slice(0, caretIdx) + best.replacement.slice(caretIdx + 1)
    : best.replacement;
  const newCaret = caretIdx >= 0
    ? triggerStart + caretIdx
    : triggerStart + cleanReplace.length;

  // Run the user's typing first, then a follow-up transaction does the expansion. Two
  // transactions = two undo steps, which lets the user undo the expansion alone.
  return [tr, {
    changes: { from: triggerStart, to: caret, insert: cleanReplace },
    selection: { anchor: newCaret },
    sequential: true,
  }];
});

// Tab key handler - keep focus in editor
const tabHandler = EditorView.domEventHandlers({
  keydown(event: KeyboardEvent, view: EditorView) {
    if (event.key === "Tab") {
      // In vim normal/visual mode, Tab is a motion (jumplist forward) — let vim handle it.
      // We only intercept in plain editing or vim insert mode (where Tab means "indent").
      const cm = getCM(view) as any;
      if (cm?.state?.vim && !cm.state.vim.insertMode) return false;
      event.preventDefault();
      const cursor = view.state.selection.main.head;
      view.dispatch({
        changes: {from: cursor, insert: "  "},
        selection: {anchor: cursor + 2}
      });
      return true;
    }
    return false;
  }
});

// Image paste: window-level capture listener (more reliable than EditorView.domEventHandlers
// for image clipboard events in Tauri webviews). Falls through to default text paste if no image.
function blobToDataURL(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result as string);
    r.onerror = () => reject(r.error);
    r.readAsDataURL(blob);
  });
}
function findImageInClipboard(cd: DataTransfer | null): Blob | null {
  if (!cd) return null;
  for (let i = 0; i < cd.files.length; i++) {
    const f = cd.files[i];
    if (f.type.startsWith("image/")) return f;
  }
  for (let i = 0; i < cd.items.length; i++) {
    const item = cd.items[i];
    if (item.kind === "file" && item.type.startsWith("image/")) {
      const f = item.getAsFile();
      if (f) return f;
    }
  }
  return null;
}
function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

async function insertImageBlob(blob: Blob) {
  if (!editorView) return;
  const dataUrl = await blobToDataURL(blob);
  const md = `![pasted](${dataUrl})`;
  const sel = editorView.state.selection.main;
  editorView.dispatch({
    changes: { from: sel.from, to: sel.to, insert: md },
    selection: { anchor: sel.from + md.length }
  });
}

async function tryReadTauriClipboardImage(): Promise<string | null> {
  try {
    const img = await readImage();
    if (!img) return null;
    const bytes = await img.rgba();
    // readImage returns raw RGBA. We need a real image format. Convert to PNG via canvas.
    const sizeRes = await img.size();
    const w = sizeRes.width, h = sizeRes.height;
    if (!w || !h || bytes.length === 0) return null;
    const canvas = document.createElement("canvas");
    canvas.width = w; canvas.height = h;
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    const imageData = ctx.createImageData(w, h);
    imageData.data.set(bytes);
    ctx.putImageData(imageData, 0, 0);
    return canvas.toDataURL("image/png");
  } catch (e) {
    return null;
  }
}

window.addEventListener("paste", async (e: ClipboardEvent) => {
  if (!editorView) return;
  // Focus check via activeElement (more reliable than EditorView.hasFocus, especially with vim mode).
  const focused = document.activeElement;
  if (!focused || !focused.closest(".cm-editor")) return;

  // We always intercept here. CodeMirror's own paste hooks won't fire because we stopPropagation.
  // We then handle image (priority) or fall back to text manually.
  e.preventDefault();
  e.stopPropagation();

  // 1) Try DOM clipboardData for image
  const blob = findImageInClipboard(e.clipboardData);
  if (blob) {
    try { await insertImageBlob(blob); return; }
    catch (err) { console.error("paste image (blob) failed:", err); }
  }

  // 2) Try Tauri clipboard plugin (more reliable when WebKitGTK doesn't expose images via DOM)
  try {
    const dataUrl = await tryReadTauriClipboardImage();
    if (dataUrl) {
      const md = `![pasted](${dataUrl})`;
      const sel = editorView.state.selection.main;
      editorView.dispatch({
        changes: { from: sel.from, to: sel.to, insert: md },
        selection: { anchor: sel.from + md.length }
      });
      return;
    }
  } catch (err) {
    console.warn("Tauri clipboard read failed:", err);
  }

  // 3) Plain text fallback. WebKitGTK sometimes leaves e.clipboardData empty
  // even when text is on the clipboard, so fall back to the Tauri plugin.
  let text = e.clipboardData?.getData("text/plain") ?? "";
  if (!text) {
    try {
      text = (await readText()) ?? "";
    } catch (err) {
      console.warn("Tauri clipboard readText failed:", err);
    }
  }
  if (text) {
    const sel = editorView.state.selection.main;
    editorView.dispatch({
      changes: { from: sel.from, to: sel.to, insert: text },
      selection: { anchor: sel.from + text.length }
    });
  }
}, true);

// Drag-and-drop: editor wrapper accepts image files dropped into it.
function setupImageDropHandlers() {
  const wrapper = document.getElementById("editor-wrapper");
  if (!wrapper) return;
  wrapper.addEventListener("dragover", (e: DragEvent) => {
    if (!e.dataTransfer) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
    wrapper.classList.add("drop-target");
  });
  wrapper.addEventListener("dragleave", () => wrapper.classList.remove("drop-target"));
  wrapper.addEventListener("drop", async (e: DragEvent) => {
    e.preventDefault();
    wrapper.classList.remove("drop-target");
    if (!editorView || !e.dataTransfer) return;
    const pos = editorView.posAtCoords({ x: e.clientX, y: e.clientY }) ?? editorView.state.selection.main.head;
    const files = Array.from(e.dataTransfer.files).filter(f => f.type.startsWith("image/"));
    if (files.length === 0) return;
    let insert = "";
    for (const f of files) {
      const dataUrl = await blobToDataURL(f);
      insert += `![${f.name || "dropped"}](${dataUrl})\n`;
    }
    editorView.dispatch({
      changes: { from: pos, insert },
      selection: { anchor: pos + insert.length }
    });
  });
}
// keep bytesToBase64 available; used elsewhere if needed
void bytesToBase64;

let isEditingSettings = false;
let previousDocContent = "";

// =============================================
// Preview pane (rendered markdown)
// =============================================
marked.setOptions({ gfm: true, breaks: true });
marked.use({
  extensions: [
    {
      name: "dryadHighlight",
      level: "inline",
      start(src: string) {
        const i = src.indexOf("==");
        return i >= 0 ? i : undefined;
      },
      tokenizer(src: string) {
        const m = /^(?<!=)==(?!=)([^=\n]+?)==(?!=)/.exec(src);
        if (m) {
          return {
            type: "dryadHighlight",
            raw: m[0],
            text: m[1],
            tokens: (this as any).lexer.inlineTokens(m[1])
          };
        }
        return undefined;
      },
      renderer(token: any) {
        const inner = (this as any).parser.parseInline(token.tokens);
        return `<mark class="dryad-highlight">${inner}</mark>`;
      }
    },
    {
      name: "dryadWikiLink",
      level: "inline",
      start(src: string) {
        const i = src.indexOf("[[");
        return i >= 0 ? i : undefined;
      },
      tokenizer(src: string) {
        const m = /^\[\[([^\]|\n]+)(?:\|([^\]\n]+))?\]\]/.exec(src);
        if (m) {
          const target = m[1].trim();
          const display = (m[2] ?? target).trim();
          return {
            type: "dryadWikiLink",
            raw: m[0],
            target,
            display,
          };
        }
        return undefined;
      },
      renderer(token: any) {
        const target: string = token.target;
        const display: string = token.display;
        const isUrl = /^https?:\/\//i.test(target);
        const href = isUrl
          ? target
          : (/\.[a-zA-Z]+$/.test(target) ? target : `${target}.md`);
        const safeHref = href.replace(/"/g, "&quot;");
        const safeText = display.replace(/[<>&]/g, c =>
          c === "<" ? "&lt;" : c === ">" ? "&gt;" : "&amp;");
        const safeWikiText = target.replace(/"/g, "&quot;");
        const dataAttr = isUrl ? "" : ` data-wiki-text="${safeWikiText}"`;
        return `<a href="${safeHref}" class="wiki-link"${dataAttr}>${safeText}</a>`;
      }
    }
  ]
});

let previewMode = false;
const previewWrapperId = "preview-wrapper";

function renderPreview() {
  const target = document.getElementById(previewWrapperId);
  if (!target || !editorView) return;
  const src = editorView.state.doc.toString();
  const rawHtml = marked.parse(src) as string;
  target.innerHTML = DOMPurify.sanitize(rawHtml, {
    ADD_ATTR: ["width", "height"],
  });
  setupImageResizing();
  annotateMissingLinks();
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function updateImageWidthInSource(src: string, width: number) {
  if (!editorView) return;
  const doc = editorView.state.doc.toString();
  const escSrc = escapeRegex(src);

  // 1) <img ... src="src" ...>
  const htmlRe = new RegExp(`<img\\b([^>]*?)src=["']${escSrc}["']([^>]*)>`, "i");
  const htmlMatch = doc.match(htmlRe);
  if (htmlMatch) {
    let tag = htmlMatch[0];
    if (/\swidth=/.test(tag)) tag = tag.replace(/\swidth=["']?\d+["']?/i, ` width="${width}"`);
    else tag = tag.replace(/<img/i, `<img width="${width}"`);
    const idx = doc.indexOf(htmlMatch[0]);
    editorView.dispatch({
      changes: { from: idx, to: idx + htmlMatch[0].length, insert: tag }
    });
    return;
  }

  // 2) ![alt](src) — convert to <img> with width
  const mdRe = new RegExp(`!\\[([^\\]]*)\\]\\(${escSrc}\\)`);
  const mdMatch = doc.match(mdRe);
  if (mdMatch) {
    const alt = mdMatch[1];
    const tag = `<img src="${src}" alt="${alt}" width="${width}">`;
    const idx = doc.indexOf(mdMatch[0]);
    editorView.dispatch({
      changes: { from: idx, to: idx + mdMatch[0].length, insert: tag }
    });
  }
}

function setupImageResizing() {
  const wrap = document.getElementById(previewWrapperId);
  if (!wrap) return;
  const imgs = Array.from(wrap.querySelectorAll("img")) as HTMLImageElement[];
  for (const img of imgs) {
    if (img.parentElement?.classList.contains("dryad-image-frame")) continue;
    const frame = document.createElement("span");
    frame.className = "dryad-image-frame";
    img.parentNode?.insertBefore(frame, img);
    frame.appendChild(img);

    for (const corner of ["nw", "ne", "sw", "se"]) {
      const handle = document.createElement("span");
      handle.className = `dryad-resize-handle dryad-resize-${corner}`;
      frame.appendChild(handle);
      handle.addEventListener("mousedown", (e) => startImageResize(e, img, frame, corner));
    }
  }
}

function startImageResize(e: MouseEvent, img: HTMLImageElement, frame: HTMLElement, corner: string) {
  e.preventDefault();
  e.stopPropagation();
  frame.classList.add("resizing");

  const startX = e.clientX;
  const startW = img.clientWidth;
  const aspect = img.naturalWidth > 0 ? img.naturalWidth / img.naturalHeight : 1;
  const grow = corner.includes("e");

  const onMove = (ev: MouseEvent) => {
    const dx = ev.clientX - startX;
    const delta = grow ? dx : -dx;
    const newW = Math.max(40, Math.round(startW + delta));
    img.style.width = `${newW}px`;
    img.style.height = `${Math.round(newW / aspect)}px`;
  };
  const onUp = () => {
    document.removeEventListener("mousemove", onMove);
    document.removeEventListener("mouseup", onUp);
    frame.classList.remove("resizing");
    const finalW = img.clientWidth;
    if (Math.abs(finalW - startW) >= 1) {
      updateImageWidthInSource(img.getAttribute("src") || "", finalW);
    }
  };
  document.addEventListener("mousemove", onMove);
  document.addEventListener("mouseup", onUp);
}

function setPreviewMode(on: boolean) {
  previewMode = on;
  localStorage.setItem("dryad-preview-mode", String(on));

  const editorEl = document.getElementById("editor-wrapper");
  const previewEl = document.getElementById(previewWrapperId);
  const toggleBtn = document.getElementById("btn-toggle-preview");

  if (!editorEl || !previewEl) return;

  if (on) {
    renderPreview();
    editorEl.hidden = true;
    previewEl.hidden = false;
    toggleBtn?.classList.add("active");
    if (toggleBtn) toggleBtn.textContent = "Edit";
  } else {
    editorEl.hidden = false;
    previewEl.hidden = true;
    toggleBtn?.classList.remove("active");
    if (toggleBtn) toggleBtn.textContent = "Preview";
    editorView?.focus();
  }
}

function docLabel(d: Doc): string {
  if (!d.path) return "untitled";
  return d.path.split(/[/\\]/).pop() || d.path;
}

function isDocDirty(d: Doc): boolean {
  if (isEditingSettings && d.id === activeDocId) return false;
  const content = (d.id === activeDocId && editorView)
    ? editorView.state.doc.toString()
    : d.state.doc.toString();
  return content !== d.lastSavedContent;
}

function updateFileStatus() {
  const nameEl = document.getElementById("current-file-name");
  const dotEl = document.getElementById("dirty-indicator");
  const d = activeDoc();
  if (!nameEl || !dotEl || !d) return;

  nameEl.textContent = docLabel(d);
  nameEl.title = d.path || "";

  if (isDocDirty(d)) dotEl.classList.add("is-dirty");
  else dotEl.classList.remove("is-dirty");

  renderTabs();
}

const updateListener = EditorView.updateListener.of((update) => {
  if (findOpen && (update.docChanged || update.selectionSet)) {
    updateFindCount();
  }
  if (update.docChanged || update.selectionSet) {
    updateSidebarStats(update.state);
  }
  if ((update.docChanged || update.selectionSet) && typewriterModeOn) {
    // Defer to next frame so the layout reflects the new caret position before we scroll.
    requestAnimationFrame(applyTypewriterScroll);
  }
  if (update.docChanged) {
    if (editorWrapper) {
      if (update.state.doc.length === 0) editorWrapper.classList.add("is-empty");
      else editorWrapper.classList.remove("is-empty");
    }
    updateFileStatus();
    if (previewMode) renderPreview();

    if (isEditingSettings) {
      try {
        const text = update.state.doc.toString();
        if (text.trim() === "") {
          if (!["faerie-light", "faerie-dark", "nord", "solarized"].includes(currentTheme)) {
            const saved = JSON.parse(localStorage.getItem("savedThemes") || "{}");
            delete saved[currentTheme];
            localStorage.setItem("savedThemes", JSON.stringify(saved));
            syncThemesToFile();
            populateThemeDropdown();
            currentTheme = "faerie-light";
            applyThemePreview("faerie-light");
          }
          document.getElementById("btn-edit-json")?.click();
          return;
        }

        const settings = JSON.parse(text);
        if (settings.colors) {
          applyCustomCSSVars(settings.colors);
          Object.assign(customVars, settings.colors);
        }
        
        if (settings.name && settings.name !== currentTheme) {
          // Only update the name in memory for live preview; 
          // actual save to localStorage happens on Ctrl+S exit
          currentTheme = settings.name;
          const sel = document.getElementById("theme-selected");
          if (sel) sel.textContent = settings.name;
        }

        if (settings.font) {
          currentFont = settings.font;
          applyFontPreview(settings.font);
          const sel = document.getElementById("font-selected");
          if (sel) sel.textContent = settings.font;
        }
        if (settings.paddingX !== undefined) {
          (document.getElementById("padding-x-slider") as HTMLInputElement).value = settings.paddingX;
          document.documentElement.style.setProperty("--editor-padding-x", `${settings.paddingX}px`);
        }
        if (settings.paddingY !== undefined) {
          (document.getElementById("padding-y-slider") as HTMLInputElement).value = settings.paddingY;
          document.documentElement.style.setProperty("--editor-padding-y", `${settings.paddingY}px`);
        }
        if (settings.fontSize !== undefined) {
          (document.getElementById("fontsize-slider") as HTMLInputElement).value = settings.fontSize;
          document.documentElement.style.setProperty("--font-size", `${settings.fontSize}px`);
        }
      } catch(e) {}
    }
  }
});

function buildEditorState(content: string): EditorState {
  const vimOn = localStorage.getItem("dryad-vim-mode") === "true";
  return EditorState.create({
    doc: content,
    extensions: [
      vimCompartment.of(vimOn ? vim() : []),
      markdown({
        extensions: [{ remove: ["SetextHeading"] }]
      }),
      syntaxHighlighting(dryadHighlightStyle),
      dryadMarkdownStyler,
      dryadHighlightStyler,
      wikiLinkLivePreview,
      mathLivePreview,
      focusModeStyler,
      editorImageRenderer,
      editorLinkClickHandler,
      headerAutoSpacer,
      snippetExpander,
      tabHandler,
      EditorView.lineWrapping,
      search({ top: false }),
      updateListener,
      EditorView.theme({
        "&": { outline: "none" },
        ".cm-scroller": { overflow: "auto" }
      })
    ]
  });
}

function createDoc(opts: { path?: string | null; content?: string } = {}): Doc {
  const content = opts.content ?? "";
  return {
    id: genDocId(),
    path: opts.path ?? null,
    lastSavedContent: content,
    state: buildEditorState(content),
  };
}

function activateDoc(id: string) {
  if (isEditingSettings) return;
  if (id === activeDocId) return;
  if (activeDocId && editorView) {
    const out = docs.find(d => d.id === activeDocId);
    if (out) out.state = editorView.state;
  }
  const target = docs.find(d => d.id === id);
  if (!target || !editorView) return;
  editorView.setState(target.state);
  // sync compartments to current global settings
  const vimOn = localStorage.getItem("dryad-vim-mode") === "true";
  editorView.dispatch({
    effects: vimCompartment.reconfigure(vimOn ? vim() : [])
  });
  activeDocId = id;
  updateEmptyClass();
  updateFileStatus();
  if (previewMode) renderPreview();
  flashTabBar();
  persistTabs();
  editorView.focus();
}

function closeDocById(id: string) {
  if (isEditingSettings) return;
  const idx = docs.findIndex(d => d.id === id);
  if (idx < 0) return;
  const doc = docs[idx];
  if (isDocDirty(doc)) {
    if (!confirm(`"${docLabel(doc)}" has unsaved changes. Close anyway?`)) return;
  }
  const wasActive = activeDocId === id;
  docs.splice(idx, 1);

  if (docs.length === 0) {
    activeDocId = null;
    const fresh = createDoc();
    docs.push(fresh);
    activateDoc(fresh.id);
    persistTabs();
    return;
  }
  if (wasActive) {
    activeDocId = null;
    const next = docs[Math.min(idx, docs.length - 1)];
    activateDoc(next.id);
  } else {
    renderTabs();
  }
  flashTabBar();
  persistTabs();
}

function newTab() {
  if (isEditingSettings) return;
  const d = createDoc();
  docs.push(d);
  activateDoc(d.id);
  persistTabs();
}

function updateEmptyClass() {
  const wrapper = document.getElementById("editor-wrapper");
  if (!wrapper || !editorView) return;
  if (editorView.state.doc.length === 0) wrapper.classList.add("is-empty");
  else wrapper.classList.remove("is-empty");
}

// =============================================
// Session persistence (paths only, by design).
// TODO future: full "Workspaces" feature with named tab sets above Recent Files.
// =============================================
// Fresh windows (opened via the +button) intentionally don't write back to the
// shared session — otherwise they'd clobber the spawning window's tab list.
const isFreshWindow = window.location.hash === "#fresh";

function persistTabs() {
  if (isFreshWindow) return;
  const data = {
    paths: docs.map(d => d.path),
    activeIdx: docs.findIndex(d => d.id === activeDocId),
  };
  try {
    localStorage.setItem("dryad-session-tabs", JSON.stringify(data));
  } catch {}
}

async function restoreSession(): Promise<boolean> {
  // Windows opened via the +button carry #fresh so they don't mirror the
  // session of whichever window spawned them.
  if (isFreshWindow) return false;
  const raw = localStorage.getItem("dryad-session-tabs");
  if (!raw) return false;
  let data: { paths: (string | null)[]; activeIdx: number };
  try {
    data = JSON.parse(raw);
  } catch {
    return false;
  }
  if (!Array.isArray(data.paths)) return false;

  let didRestore = false;
  for (const p of data.paths) {
    if (!p) continue; // untitled tabs aren't persisted
    try {
      const content = await readTextFile(p);
      const d = createDoc({ path: p, content });
      docs.push(d);
      didRestore = true;
    } catch (e) {
      console.warn("Failed to restore tab:", p, e);
    }
  }

  if (!didRestore) return false;

  // Drop any pre-existing placeholder/untitled doc
  for (let i = docs.length - 1; i >= 0; i--) {
    if (docs[i].path === null && docs[i].state.doc.length === 0 && docs.length > 1) {
      if (docs[i].id === activeDocId) activeDocId = null;
      docs.splice(i, 1);
    }
  }

  // Choose active doc: respect saved activeIdx if it points to a path that survived
  const savedActivePath = data.paths[data.activeIdx];
  let activeTarget: Doc | undefined;
  if (typeof savedActivePath === "string") {
    activeTarget = docs.find(d => d.path === savedActivePath);
  }
  if (!activeTarget) activeTarget = docs[0];
  activeDocId = activeTarget.id;

  return true;
}

const editorWrapper = document.getElementById("editor-wrapper");
if (editorWrapper) {
  editorWrapper.classList.add("is-empty");
  const initialDoc = createDoc();
  docs.push(initialDoc);
  activeDocId = initialDoc.id;

  editorView = new EditorView({
    state: initialDoc.state,
    parent: editorWrapper
  });

  setupImageDropHandlers();
  updateSidebarStats(editorView.state);

  // Try to restore previous session; if nothing to restore, show splash.
  restoreSession().then(restored => {
    if (restored && editorView) {
      const target = activeDoc();
      if (target) editorView.setState(target.state);
      const vimOn = localStorage.getItem("dryad-vim-mode") === "true";
      editorView.dispatch({
        effects: vimCompartment.reconfigure(vimOn ? vim() : [])
      });
      updateEmptyClass();
      updateFileStatus();
      if (previewMode) renderPreview();
    } else {
      showSplashOverlay();
    }
  });
  
  // Initialize File-based storage
  initFileStorage();

  // Universal Header Listeners
  document.getElementById("btn-new-mobile")?.addEventListener("click", openNewWindow);
  document.getElementById("btn-open-mobile")?.addEventListener("click", openFile);
  document.getElementById("btn-save-mobile")?.addEventListener("click", saveFile);
  
  document.getElementById("btn-clear-history")?.addEventListener("click", () => {
    localStorage.setItem("recentFiles", "[]");
    renderRecentFiles();
    syncRecentFilesToFile();
  });
}

let baseDir = "";
async function initFileStorage() {
  try {
    baseDir = await appLocalDataDir();
    console.log("DRYAD DATA DIR:", baseDir);
    if (!(await exists(baseDir))) {
      await mkdir(baseDir, { recursive: true });
    }
    
    // Load themes
    const themesPath = await join(baseDir, "themes.json");
    if (await exists(themesPath)) {
      const themesData = await readTextFile(themesPath);
      localStorage.setItem("savedThemes", themesData);
      populateThemeDropdown();
    }
    
    // Load recent files from recent-files.md
    const recentPath = await join(baseDir, "recent-files.md");
    if (await exists(recentPath)) {
      const recentData = await readTextFile(recentPath);
      // Expecting lines like: - [path](file://path)
      const lines = recentData.split("\n");
      const paths = lines
        .filter(l => l.startsWith("- "))
        .map(l => {
          const match = l.match(/\((.*?)\)/);
          return match ? match[1].replace("file://", "") : null;
        })
        .filter(p => p !== null);
      localStorage.setItem("recentFiles", JSON.stringify(paths));
      renderRecentFiles();
    }
  } catch (e) {
    console.error("Failed to init file storage:", e);
  }
}

async function syncThemesToFile() {
  if (!baseDir) return;
  const themesPath = await join(baseDir, "themes.json");
  const themesData = localStorage.getItem("savedThemes") || "{}";
  await writeTextFile(themesPath, themesData);
}

async function syncRecentFilesToFile() {
  if (!baseDir) return;
  const recentPath = await join(baseDir, "recent-files.md");
  const paths = JSON.parse(localStorage.getItem("recentFiles") || "[]");
  const markdown = "# Recent Files\n\n" + paths.map((p: string) => `- [${p}](file://${p})`).join("\n");
  await writeTextFile(recentPath, markdown);
}

// Walks `content` for ![...](data:image/<ext>;base64,<b64>) occurrences and writes each to disk
// next to `mdPath`, returning the rewritten markdown.
async function materializeImagesIfNeeded(content: string, mdPath: string): Promise<string> {
  if (!content.includes("data:image/")) return content;
  const dir = await dirname(mdPath);
  const re = /!\[([^\]]*)\]\(data:image\/([a-zA-Z0-9+]+);base64,([A-Za-z0-9+/=]+)\)/g;

  const replacements: Array<{ from: number; to: number; insert: string }> = [];
  let m: RegExpExecArray | null;
  let counter = 0;
  while ((m = re.exec(content)) !== null) {
    const alt = m[1];
    const ext = m[2] === "jpeg" ? "jpg" : m[2];
    const b64 = m[3];
    counter++;
    const stamp = `${Date.now()}-${counter}`;
    const filename = `pasted-${stamp}.${ext}`;
    const imgPath = await join(dir, filename);

    const binary = atob(b64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    try {
      await writeFile(imgPath, bytes);
    } catch (e) {
      console.error("Failed to write pasted image:", e);
      continue;
    }
    replacements.push({
      from: m.index,
      to: m.index + m[0].length,
      insert: `![${alt || filename}](${filename})`
    });
  }
  if (replacements.length === 0) return content;

  // Apply replacements right-to-left so indices stay valid.
  let out = content;
  for (let i = replacements.length - 1; i >= 0; i--) {
    const r = replacements[i];
    out = out.slice(0, r.from) + r.insert + out.slice(r.to);
  }
  return out;
}

// File Operations Logic
async function openPathInTab(path: string) {
  if (!editorView) return;
  try {
    const content = await readTextFile(path);

    // already open? activate
    const existing = docs.find(d => d.path === path);
    if (existing) {
      activateDoc(existing.id);
      // refresh content from disk in case file changed externally
      if (editorView.state.doc.toString() !== content) {
        editorView.dispatch({
          changes: { from: 0, to: editorView.state.doc.length, insert: content }
        });
        existing.lastSavedContent = content;
      }
      updateRecentFiles(path);
      updateFileStatus();
      return;
    }

    // reuse active tab if it's blank + untitled
    const cur = activeDoc();
    if (cur && cur.path === null && editorView.state.doc.length === 0) {
      cur.path = path;
      cur.lastSavedContent = content;
      editorView.dispatch({
        changes: { from: 0, to: editorView.state.doc.length, insert: content }
      });
    } else {
      const d = createDoc({ path, content });
      docs.push(d);
      activateDoc(d.id);
    }
    updateRecentFiles(path);
    updateFileStatus();
    persistTabs();
  } catch (e) {
    console.error("Failed to open path:", e);
  }
}

async function openFile() {
  try {
    const file = await open({
      multiple: false,
      filters: [{ name: "Markdown", extensions: ["md", "markdown", "txt"] }]
    });
    if (file && typeof file === "string") {
      await openPathInTab(file);
      closeSidebar();
    }
  } catch (error) {
    console.error("Failed to open file:", error);
  }
}

async function saveFile() {
  if (!editorView) return;
  const cur = activeDoc();
  if (!cur) return;
  try {
    let pathToSave = cur.path;
    if (!pathToSave) {
      const content = editorView.state.doc.toString();
      const firstWordMatch = content.match(/[a-zA-Z0-9]+/);
      const firstWord = firstWordMatch ? firstWordMatch[0] : "";
      const defaultFileName = firstWord ? `${firstWord.toLowerCase()}.md` : "untitled.md";
      const lastDir = localStorage.getItem("lastSaveDir");

      const file = await save({
        defaultPath: lastDir ? await join(lastDir, defaultFileName) : defaultFileName,
        filters: [{ name: "Markdown", extensions: ["md", "markdown", "txt"] }]
      });

      if (file) {
        pathToSave = file;
        cur.path = file;
        localStorage.setItem("lastSaveDir", await dirname(file));
      } else {
        return;
      }
    }

    if (pathToSave) {
      const original = editorView.state.doc.toString();
      let finalContent = await materializeImagesIfNeeded(original, pathToSave);
      finalContent = await rewriteAbsoluteWikiLinks(finalContent, pathToSave);
      await writeTextFile(pathToSave, finalContent);
      cur.lastSavedContent = finalContent;
      if (finalContent !== original) {
        editorView.dispatch({
          changes: { from: 0, to: editorView.state.doc.length, insert: finalContent }
        });
      }
      await patchSourceDocAfterSave(cur);
      await processWikiOriginsTargeting(cur);
      updateRecentFiles(pathToSave);
      updateFileStatus();
      persistTabs();
      closeSidebar();
    }
  } catch (error) {
    console.error("Failed to save file:", error);
  }
}

async function saveFileAs() {
  if (!editorView) return;
  const cur = activeDoc();
  if (!cur) return;
  try {
    const content = editorView.state.doc.toString();
    const firstWordMatch = content.match(/[a-zA-Z0-9]+/);
    const firstWord = firstWordMatch ? firstWordMatch[0] : "";
    const defaultFileName = firstWord ? `${firstWord.toLowerCase()}.md` : "untitled.md";
    const lastDir = cur.path ? await dirname(cur.path) : localStorage.getItem("lastSaveDir");

    const file = await save({
      defaultPath: lastDir ? await join(lastDir, defaultFileName) : defaultFileName,
      filters: [{ name: "Markdown", extensions: ["md", "markdown", "txt"] }]
    });

    if (file) {
      const original = editorView.state.doc.toString();
      let finalContent = await materializeImagesIfNeeded(original, file);
      finalContent = await rewriteAbsoluteWikiLinks(finalContent, file);
      await writeTextFile(file, finalContent);
      cur.path = file;
      cur.lastSavedContent = finalContent;
      if (finalContent !== original) {
        editorView.dispatch({
          changes: { from: 0, to: editorView.state.doc.length, insert: finalContent }
        });
      }
      await patchSourceDocAfterSave(cur);
      await processWikiOriginsTargeting(cur);
      localStorage.setItem("lastSaveDir", await dirname(file));
      updateRecentFiles(file);
      updateFileStatus();
      persistTabs();
      closeSidebar();
    }
  } catch (error) {
    console.error("Failed to save file as:", error);
  }
}

// =============================================
// Action registry + rebindable keybinds
// =============================================
function openNewWindow() {
  // #fresh tells the new window to skip session restore so it boots empty
  // instead of mirroring whatever this window currently has open.
  new WebviewWindow(`dryad-${Date.now()}`, {
    url: "index.html#fresh",
    title: "Dryad",
    x: 80,
    y: 80,
    decorations: false
  });
}

function highlightSelection() {
  if (!editorView) return;
  const view = editorView;
  const { from, to } = view.state.selection.main;
  if (from === to) {
    view.dispatch({
      changes: { from, insert: "====" },
      selection: { anchor: from + 2 }
    });
    view.focus();
    return;
  }
  const before = view.state.sliceDoc(Math.max(0, from - 2), from);
  const after = view.state.sliceDoc(to, Math.min(view.state.doc.length, to + 2));
  if (before === "==" && after === "==") {
    view.dispatch({
      changes: [
        { from: from - 2, to: from, insert: "" },
        { from: to, to: to + 2, insert: "" }
      ],
      selection: { anchor: from - 2, head: to - 2 }
    });
  } else {
    const selected = view.state.sliceDoc(from, to);
    view.dispatch({
      changes: { from, to, insert: `==${selected}==` },
      selection: { anchor: from + 2, head: from + 2 + selected.length }
    });
  }
  view.focus();
}

function wrapSelectionWithMarker(marker: string) {
  if (!editorView) return;
  const view = editorView;
  const { from, to } = view.state.selection.main;
  const len = marker.length;
  if (from === to) {
    view.dispatch({
      changes: { from, insert: marker + marker },
      selection: { anchor: from + len }
    });
    view.focus();
    return;
  }
  const before = view.state.sliceDoc(Math.max(0, from - len), from);
  const after = view.state.sliceDoc(to, Math.min(view.state.doc.length, to + len));
  if (before === marker && after === marker) {
    view.dispatch({
      changes: [
        { from: from - len, to: from, insert: "" },
        { from: to, to: to + len, insert: "" }
      ],
      selection: { anchor: from - len, head: to - len }
    });
  } else {
    const selected = view.state.sliceDoc(from, to);
    view.dispatch({
      changes: { from, to, insert: `${marker}${selected}${marker}` },
      selection: { anchor: from + len, head: from + len + selected.length }
    });
  }
  view.focus();
}

interface KeybindAction {
  id: string;
  label: string;
  defaultKey: string;        // empty string = unbound by default
  handler: () => void;
}

const actions: KeybindAction[] = [
  { id: "save",       label: "Save File",       defaultKey: "Mod+S",       handler: () => {
    if (isEditingSettings) document.getElementById("btn-edit-json")?.click();
    else saveFile();
  }},
  { id: "saveAs",     label: "Save As...",      defaultKey: "Mod+Shift+S", handler: () => saveFileAs() },
  { id: "open",       label: "Open File",       defaultKey: "Mod+O",       handler: () => openFile() },
  { id: "newTab",     label: "New Tab",         defaultKey: "Mod+T",       handler: () => newTab() },
  { id: "closeTab",   label: "Close Tab",       defaultKey: "Mod+W",       handler: () => {
    if (activeDocId) closeDocById(activeDocId);
  }},
  { id: "newWindow",  label: "New Window",      defaultKey: "Mod+N",       handler: openNewWindow },
  { id: "togglePreview", label: "Toggle Preview", defaultKey: "Mod+P",     handler: () => setPreviewMode(!previewMode) },
  { id: "toggleSidebar", label: "Toggle Sidebar", defaultKey: "Mod+\\",    handler: () => {
    if (sidebarOpen) closeSidebar(); else openSidebar();
  }},
  { id: "toggleVim",  label: "Toggle Vim Mode", defaultKey: "Mod+Alt+V",   handler: () => {
    setVimMode(!(localStorage.getItem("dryad-vim-mode") === "true"));
  }},
  { id: "toggleTabsBar", label: "Toggle Tabs Bar", defaultKey: "",         handler: () => {
    const enabled = !document.body.classList.contains("tabs-disabled");
    applyTabsSetting(!enabled);
    if (tabsToggleEl) tabsToggleEl.checked = !enabled;
  }},
  { id: "highlight",  label: "Highlight Selection", defaultKey: "Mod+E",   handler: highlightSelection },
  { id: "bold",       label: "Bold (Wrap **…**)",   defaultKey: "Mod+B",   handler: () => wrapSelectionWithMarker("**") },
  { id: "italic",     label: "Italic (Wrap *…*)",   defaultKey: "Mod+I",   handler: () => wrapSelectionWithMarker("*") },
  { id: "find",       label: "Find",                defaultKey: "Mod+F",   handler: () => openFind() },
  { id: "findReplace", label: "Find & Replace",     defaultKey: "Mod+H",   handler: () => openFind(true) },
];

let keybindMap: Record<string, string> = JSON.parse(localStorage.getItem("dryad-keybinds") || "{}");
let isRecordingKeybind = false;

function getBinding(actionId: string): string {
  if (actionId in keybindMap) return keybindMap[actionId];
  return actions.find(a => a.id === actionId)?.defaultKey ?? "";
}

function eventToCombo(e: KeyboardEvent): string {
  // ignore pure modifier keystrokes
  if (["Control", "Meta", "Shift", "Alt"].includes(e.key)) return "";
  const parts: string[] = [];
  if (e.ctrlKey || e.metaKey) parts.push("Mod");
  if (e.altKey) parts.push("Alt");
  if (e.shiftKey) parts.push("Shift");
  let key = e.key;
  if (key === " ") key = "Space";
  else if (key.length === 1) key = key.toUpperCase();
  parts.push(key);
  return parts.join("+");
}

function formatComboForDisplay(combo: string): string {
  if (!combo) return "—";
  const isMacUA = navigator.userAgent.includes("Mac");
  return combo
    .replace("Mod", isMacUA ? "⌘" : "Ctrl")
    .replace("Shift", isMacUA ? "⇧" : "Shift")
    .replace("Alt", isMacUA ? "⌥" : "Alt")
    .split("+")
    .join(isMacUA ? "" : "+");
}

document.addEventListener("keydown", (e) => {
  if (isRecordingKeybind) return; // recorder handles it
  // Don't dispatch if the user is typing inside a normal HTML input/textarea (excluding the editor itself)
  const target = e.target as HTMLElement;
  const inFormField = target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA") && !target.closest(".cm-editor");
  if (inFormField) return;

  const combo = eventToCombo(e);
  if (!combo) return;
  for (const action of actions) {
    if (combo && combo === getBinding(action.id)) {
      e.preventDefault();
      action.handler();
      return;
    }
  }
});

// OS Specific Logic
const isMac = navigator.userAgent.includes("Mac");
if (isMac) setupMacMenu();

async function setupMacMenu() {
  try {
    const newItem = await MenuItem.new({ text: "New Window", action: openNewWindow, accelerator: "CmdOrCtrl+N" });
    const openItem = await MenuItem.new({ text: "Open...", action: openFile, accelerator: "CmdOrCtrl+O" });
    const saveItem = await MenuItem.new({ text: "Save", action: saveFile, accelerator: "CmdOrCtrl+S" });
    const saveAsItem = await MenuItem.new({ text: "Save As...", action: saveFileAs, accelerator: "Shift+CmdOrCtrl+S" });
    const fileMenu = await Submenu.new({ text: "File", items: [newItem, openItem, saveItem, saveAsItem] });
    
    const editMenu = await Submenu.new({
      text: "Edit",
      items: [
        await PredefinedMenuItem.new({ item: "Undo" }),
        await PredefinedMenuItem.new({ item: "Redo" }),
        await PredefinedMenuItem.new({ item: "Separator" }),
        await PredefinedMenuItem.new({ item: "Cut" }),
        await PredefinedMenuItem.new({ item: "Copy" }),
        await PredefinedMenuItem.new({ item: "Paste" }),
        await PredefinedMenuItem.new({ item: "SelectAll" }),
      ]
    });
    
    const menu = await Menu.new({
      items: [
        await Submenu.new({ text: "Dryad", items: [await PredefinedMenuItem.new({ item: "Quit" })] }),
        fileMenu,
        editMenu
      ]
    });
    await menu.setAsAppMenu();
  } catch (e) {
    console.error("Failed to setup menu:", e);
  }
}

// State & UI tracking
const sidebar = document.getElementById("sidebar");
const sidebarSlider = document.getElementById("sidebar-slider");
const edgeTrigger = document.querySelector(".edge-trigger");

let sidebarOpen = false;
let pinSidebar = false;
let currentPane = "main";
let activeInteractingElement: HTMLElement | null = null; // for selective fade

function openSidebar() {
  sidebar?.classList.add("open");
  sidebarOpen = true;
}

function closeSidebar() {
  sidebar?.classList.remove("open");
  sidebarOpen = false;
  activeInteractingElement = null;
  // Delay sliding panes back to main so it doesn't look weird while closing
  setTimeout(() => {
    sidebarSlider?.classList.remove("show-settings", "show-theme", "show-keybinds", "show-snippets");
    currentPane = "main";
  }, 300);
}

// iPad / Mobile Detection
const isIPad = !!navigator.maxTouchPoints && 
               navigator.maxTouchPoints > 2 && 
               /MacIntel/.test(navigator.platform);
const isMobile = isIPad || /iPhone|Android/.test(navigator.userAgent);

if (isMobile) {
  document.body.classList.add("is-mobile");
  
  // Swipe to open logic
  let touchStartX = 0;
  edgeTrigger?.addEventListener("touchstart", (e) => {
    touchStartX = (e as TouchEvent).touches[0].clientX;
  });
  
  edgeTrigger?.addEventListener("touchmove", (e) => {
    const deltaX = (e as TouchEvent).touches[0].clientX - touchStartX;
    if (deltaX > 20 && !sidebarOpen) {
      openSidebar();
    }
  });

  // Swipe to close logic
  sidebar?.addEventListener("touchstart", (e) => {
    touchStartX = (e as TouchEvent).touches[0].clientX;
  });
  sidebar?.addEventListener("touchmove", (e) => {
    const deltaX = touchStartX - (e as TouchEvent).touches[0].clientX;
    if (deltaX > 40 && sidebarOpen && !pinSidebar) {
      closeSidebar();
    }
  });

  // iPadOS handles viewport resizing natively when the keyboard appears.
  // Manual height adjustment removed to prevent blank areas.
}

edgeTrigger?.addEventListener("mouseenter", openSidebar);

// Sticky Pin logic
const btnPin = document.getElementById("btn-pin");
btnPin?.addEventListener("click", () => {
  pinSidebar = !pinSidebar;
  if (pinSidebar) btnPin.classList.add("active");
  else btnPin.classList.remove("active");
});

// Smart hover-to-close with buffer
document.addEventListener("mousemove", (e) => {
  if (!sidebarOpen || pinSidebar) return;
  const sidebarRect = sidebar?.getBoundingClientRect();
  if (!sidebarRect) return;
  
  const buffer = currentPane === "main" ? 15 : 50;
  const rightBound = 260 + buffer; // Hardcoded hit-box to avoid closing during open transition
  
  if (
    e.clientX > rightBound ||
    e.clientY < sidebarRect.top - buffer ||
    e.clientY > sidebarRect.bottom + buffer ||
    e.clientX < sidebarRect.left - buffer
  ) {
    closeSidebar();
  }
});

let isMouseDown = false;
document.addEventListener("mousedown", () => isMouseDown = true);
document.addEventListener("mouseup", () => {
  isMouseDown = false;
  sidebar?.classList.remove("intersect-fade");
  document.querySelectorAll(".active-element").forEach(el => el.classList.remove("active-element"));
});

// Intersect Fading & Selective Opacity
document.addEventListener("mousemove", () => {
  if (sidebarOpen && activeInteractingElement && isMouseDown) {
    const maxWidthStr = getComputedStyle(document.documentElement).getPropertyValue("--editor-max-width");
    const padStr = getComputedStyle(document.documentElement).getPropertyValue("--editor-padding-x");
    const maxWidth = parseInt(maxWidthStr) || 800;
    const paddingX = parseInt(padStr) || 40;
    
    const textLeft = (window.innerWidth / 2) - (maxWidth / 2) + paddingX;
    
    if (textLeft < 260) {
      sidebar?.classList.add("intersect-fade");
      activeInteractingElement.classList.add("active-element");
      if (activeInteractingElement === pickerModal && activeColorField) {
        document.getElementById(`row-${activeColorField}`)?.classList.add("active-element");
      }
    } else {
      sidebar?.classList.remove("intersect-fade");
      activeInteractingElement.classList.remove("active-element");
      if (activeColorField) document.getElementById(`row-${activeColorField}`)?.classList.remove("active-element");
    }
  } else if (!isMouseDown) {
    sidebar?.classList.remove("intersect-fade");
    document.querySelectorAll(".active-element").forEach(el => el.classList.remove("active-element"));
  }
});

// Navigation
document.getElementById("btn-settings")?.addEventListener("click", () => {
  sidebarSlider?.classList.add("show-settings");
  currentPane = "settings";
});
document.getElementById("btn-back-main")?.addEventListener("click", () => {
  sidebarSlider?.classList.remove("show-settings", "show-theme", "show-keybinds");
  currentPane = "main";
});
document.getElementById("btn-open-font-loader")?.addEventListener("click", () => {
  sidebarSlider?.classList.add("show-font");
  currentPane = "font";
});
document.getElementById("btn-back-settings-from-font")?.addEventListener("click", () => {
  sidebarSlider?.classList.remove("show-font");
  currentPane = "settings";
});
document.getElementById("btn-open-theme-builder")?.addEventListener("click", () => {
  sidebarSlider?.classList.add("show-theme");
  currentPane = "theme";
  document.getElementById("theme-builder-title")!.textContent = `Edit Theme (${currentTheme})`;
  
  const computed = getComputedStyle(document.documentElement);
  themeFields.forEach(f => {
    customVars[f.id] = computed.getPropertyValue(f.id).trim();
  });
  renderThemeBuilder();
});
document.getElementById("btn-back-settings-from-theme")?.addEventListener("click", () => {
  sidebarSlider?.classList.remove("show-theme");
  currentPane = "settings";
  activeInteractingElement = null; // stop fading if any
});
document.getElementById("btn-open-keybinds")?.addEventListener("click", () => {
  sidebarSlider?.classList.add("show-keybinds");
  currentPane = "keybinds";
  renderKeybindList();
});
document.getElementById("btn-back-settings-from-keybinds")?.addEventListener("click", () => {
  sidebarSlider?.classList.remove("show-keybinds");
  currentPane = "settings";
});
document.getElementById("btn-open-snippets")?.addEventListener("click", () => {
  sidebarSlider?.classList.add("show-snippets");
  currentPane = "snippets";
  renderSnippetList();
});
document.getElementById("btn-back-settings-from-snippets")?.addEventListener("click", () => {
  sidebarSlider?.classList.remove("show-snippets");
  currentPane = "settings";
});

document.getElementById("btn-open-splash")?.addEventListener("click", async () => {
  try {
    const path = await getSplashTextsPath();
    if (!(await exists(path))) {
      await writeTextFile(path, DEFAULT_SPLASH_TEXTS);
    }
    await openPathInTab(path);
    closeSidebar();
  } catch (e) {
    console.error("Failed to open splash-texts.md:", e);
  }
});

// =============================================
// Vim mode toggle
// =============================================
function setVimMode(on: boolean) {
  // Dismiss any visible vim notification before tearing down the panel,
  // otherwise its dismiss timer fires later against a detached node.
  if (!on && editorView) {
    const cm = getCM(editorView) as any;
    cm?.state?.currentNotificationClose?.();
    cm?.state?.closeVimNotification?.();
  }
  localStorage.setItem("dryad-vim-mode", String(on));
  editorView?.dispatch({
    effects: vimCompartment.reconfigure(on ? vim() : [])
  });
  const cb = document.getElementById("vim-toggle") as HTMLInputElement | null;
  if (cb) cb.checked = on;
}
const vimToggleEl = document.getElementById("vim-toggle") as HTMLInputElement | null;
if (vimToggleEl) {
  vimToggleEl.checked = localStorage.getItem("dryad-vim-mode") === "true";
  vimToggleEl.addEventListener("change", () => setVimMode(vimToggleEl.checked));
}

// =============================================
// Tab bar
// =============================================
let dragSrcId: string | null = null;

function renderTabs() {
  const list = document.getElementById("tab-list");
  if (!list) return;
  list.innerHTML = "";
  for (const d of docs) {
    const tab = document.createElement("div");
    tab.className = "tab" + (d.id === activeDocId ? " active" : "");
    tab.dataset.id = d.id;
    tab.draggable = true;

    const name = document.createElement("span");
    name.className = "tab-name";
    name.textContent = docLabel(d);
    name.title = d.path || "untitled";

    const dirty = document.createElement("span");
    dirty.className = "tab-dirty" + (isDocDirty(d) ? " is-dirty" : "");

    const close = document.createElement("button");
    close.className = "tab-close";
    close.textContent = "×";
    close.title = "Close tab";
    close.addEventListener("click", (e) => {
      e.stopPropagation();
      closeDocById(d.id);
    });

    tab.appendChild(name);
    tab.appendChild(dirty);
    tab.appendChild(close);
    tab.addEventListener("click", () => activateDoc(d.id));
    tab.addEventListener("auxclick", (e) => {
      if ((e as MouseEvent).button === 1) closeDocById(d.id);
    });

    // Drag-to-reorder
    tab.addEventListener("dragstart", (e) => {
      dragSrcId = d.id;
      if (e.dataTransfer) {
        e.dataTransfer.effectAllowed = "move";
        e.dataTransfer.setData("text/plain", d.id);
      }
      tab.classList.add("dragging");
    });
    tab.addEventListener("dragend", () => {
      tab.classList.remove("dragging");
      list.querySelectorAll(".tab.drag-over").forEach(el => el.classList.remove("drag-over"));
      dragSrcId = null;
    });
    tab.addEventListener("dragover", (e) => {
      if (!dragSrcId || dragSrcId === d.id) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
      tab.classList.add("drag-over");
    });
    tab.addEventListener("dragleave", () => tab.classList.remove("drag-over"));
    tab.addEventListener("drop", (e) => {
      e.preventDefault();
      tab.classList.remove("drag-over");
      if (!dragSrcId || dragSrcId === d.id) return;
      const fromIdx = docs.findIndex(x => x.id === dragSrcId);
      const toIdx = docs.findIndex(x => x.id === d.id);
      if (fromIdx < 0 || toIdx < 0) return;
      const [moved] = docs.splice(fromIdx, 1);
      docs.splice(toIdx, 0, moved);
      renderTabs();
      persistTabs();
    });

    list.appendChild(tab);
  }
  persistTabs();
}

document.getElementById("btn-new-tab")?.addEventListener("click", () => newTab());

// Top-edge reveal + transient flash on tab events
const tabBarEl = document.getElementById("tab-bar");
const tabTriggerEl = document.getElementById("tab-bar-trigger");
let tabBarHovered = false;
let tabFlashTimer: number | null = null;

function showTabBar() { tabBarEl?.classList.add("show"); }
function hideTabBar() { if (!tabBarHovered) tabBarEl?.classList.remove("show"); }

function flashTabBar() {
  if (document.body.classList.contains("tabs-disabled")) return;
  showTabBar();
  if (tabFlashTimer !== null) clearTimeout(tabFlashTimer);
  tabFlashTimer = window.setTimeout(() => {
    tabFlashTimer = null;
    hideTabBar();
  }, 2000);
}

tabTriggerEl?.addEventListener("mouseenter", () => {
  tabBarHovered = true;
  showTabBar();
});
tabBarEl?.addEventListener("mouseenter", () => { tabBarHovered = true; showTabBar(); });
tabBarEl?.addEventListener("mouseleave", () => {
  tabBarHovered = false;
  if (tabFlashTimer === null) hideTabBar();
});

// Dismiss the flash on first user keystroke (unless mouse is on the bar)
document.addEventListener("keydown", () => {
  if (tabFlashTimer !== null && !tabBarHovered) {
    clearTimeout(tabFlashTimer);
    tabFlashTimer = null;
    hideTabBar();
  }
}, true);

// Settings: tabs bar visibility
const tabsToggleEl = document.getElementById("tabs-toggle") as HTMLInputElement | null;
function applyTabsSetting(enabled: boolean) {
  if (enabled) document.body.classList.remove("tabs-disabled");
  else document.body.classList.add("tabs-disabled");
  localStorage.setItem("dryad-tabs-bar", String(enabled));
}
const tabsBarEnabled = localStorage.getItem("dryad-tabs-bar");
applyTabsSetting(tabsBarEnabled === null ? true : tabsBarEnabled === "true");
if (tabsToggleEl) {
  tabsToggleEl.checked = !document.body.classList.contains("tabs-disabled");
  tabsToggleEl.addEventListener("change", () => applyTabsSetting(tabsToggleEl.checked));
}

renderTabs();

// Highlight mode (text-fill default, bg via toggle)
const highlightModeToggle = document.getElementById("highlight-mode-toggle") as HTMLInputElement | null;
function applyHighlightMode(bg: boolean) {
  if (bg) document.body.classList.add("highlight-mode-bg");
  else document.body.classList.remove("highlight-mode-bg");
  localStorage.setItem("dryad-highlight-bg", String(bg));
}
applyHighlightMode(localStorage.getItem("dryad-highlight-bg") === "true");
if (highlightModeToggle) {
  highlightModeToggle.checked = document.body.classList.contains("highlight-mode-bg");
  highlightModeToggle.addEventListener("change", () => applyHighlightMode(highlightModeToggle.checked));
}

// Math syntax toggle (LaTeX default; on = AsciiMath converted to LaTeX before KaTeX)
const mathSyntaxToggle = document.getElementById("math-syntax-toggle") as HTMLInputElement | null;
if (mathSyntaxToggle) {
  mathSyntaxToggle.checked = mathSyntax === "asciimath";
  mathSyntaxToggle.addEventListener("change", () => {
    mathSyntax = mathSyntaxToggle.checked ? "asciimath" : "latex";
    localStorage.setItem("dryad-math-syntax", mathSyntax);
    refreshAllMathDecorations();
  });
}

// Focus mode + granularity wiring
document.getElementById("btn-toggle-focus")?.addEventListener("click", () => {
  setFocusMode(!focusModeOn);
});
if (focusModeOn) document.getElementById("btn-toggle-focus")?.classList.add("active");
const focusGranToggle = document.getElementById("focus-granularity-toggle") as HTMLInputElement | null;
if (focusGranToggle) {
  focusGranToggle.checked = focusGranularity === "paragraph";
  focusGranToggle.addEventListener("change", () => {
    setFocusGranularity(focusGranToggle.checked ? "paragraph" : "sentence");
  });
}

// Typewriter wiring
document.getElementById("btn-toggle-typewriter")?.addEventListener("click", () => {
  setTypewriterMode(!typewriterModeOn);
});
if (typewriterModeOn) {
  document.getElementById("btn-toggle-typewriter")?.classList.add("active");
  document.body.classList.add("typewriter-mode");
}

// Reading WPM input
const readingWpmInput = document.getElementById("reading-wpm-input") as HTMLInputElement | null;
if (readingWpmInput) {
  readingWpmInput.value = String(getReadingWpm());
  readingWpmInput.addEventListener("input", () => {
    const v = parseInt(readingWpmInput.value);
    if (Number.isFinite(v) && v > 0) setReadingWpm(v);
  });
}

// Preview toggle wiring
document.getElementById("btn-toggle-preview")?.addEventListener("click", () => {
  setPreviewMode(!previewMode);
});

// Resolve a relative href against the active doc's directory.
async function resolveLocalLink(href: string): Promise<string | null> {
  const cur = activeDoc();
  if (!cur) return null;
  // Already absolute path?
  if (/^([a-zA-Z]:[/\\]|\/)/.test(href)) return href;
  if (!cur.path) return null; // can't resolve relative without a saved file
  const dir = await dirname(cur.path);
  return await join(dir, href);
}

// Follow a link href. external → system browser; local file → open in tab.
// If `wikiSource` is provided and the local file is missing, spawn a stub tab whose
// first save will rewrite the source doc's [[wikiText]] link to the saved relative path.
async function followLink(href: string, wikiSource?: { sourceDocId: string; wikiText: string }) {
  if (/^https?:\/\//i.test(href) || /^mailto:/i.test(href)) {
    openUrl(href).catch(err => console.error("Failed to open url:", err));
    return;
  }
  if (href.startsWith("#")) return;

  // If we already spawned a stub tab for this same source+wikiText, just activate
  // it instead of creating a new blank tab. Happens when source is unsaved (so
  // patchSourceDocAfterSave can't rewrite the link) and the user re-clicks.
  if (wikiSource) {
    const existing = docs.find(d =>
      d.wikiOrigin
      && d.wikiOrigin.sourceDocId === wikiSource.sourceDocId
      && d.wikiOrigin.wikiText === wikiSource.wikiText
    );
    if (existing) {
      activateDoc(existing.id);
      return;
    }
  }

  const resolved = await resolveLocalLink(href);
  if (!resolved) {
    if (wikiSource) {
      // No saved source path → just open a blank tab tagged with wikiOrigin.
      const d = createDoc({ content: "" });
      d.wikiOrigin = wikiSource;
      docs.push(d);
      activateDoc(d.id);
      return;
    }
    alert("Save the current file before using relative links.");
    return;
  }

  if (await exists(resolved)) {
    await openPathInTab(resolved);
    return;
  }
  if (wikiSource) {
    // Don't write the file yet — let the user save it wherever they want via Cmd+S.
    const d = createDoc({ content: "" });
    d.wikiOrigin = wikiSource;
    docs.push(d);
    activateDoc(d.id);
    return;
  }
  if (confirm(`"${href}" doesn't exist. Create it?`)) {
    try {
      await writeTextFile(resolved, "");
      await openPathInTab(resolved);
    } catch (err) {
      console.error("Failed to create file:", err);
      alert(`Could not create ${href}: ${err}`);
    }
  }
}

// Compute a forward-slash relative path from a directory to a file.
function computeRelativePath(fromDir: string, toFile: string): string {
  const fromParts = fromDir.split(/[/\\]/).filter(Boolean);
  const toParts = toFile.split(/[/\\]/).filter(Boolean);
  let common = 0;
  while (common < fromParts.length && common < toParts.length
         && fromParts[common] === toParts[common]) common++;
  const ups = "../".repeat(fromParts.length - common);
  const rest = toParts.slice(common).join("/");
  return (ups + rest) || ".";
}

// Patch the source doc's [[wikiText]] link to point at savedDoc.
// If source is saved, use a relative path; if not, fall back to absolute so
// the rewritten link is still clickable from the unsaved source. The user's
// original wikiText becomes the display alias.
async function patchSourceDocAfterSave(savedDoc: Doc) {
  if (!savedDoc.wikiOrigin || !savedDoc.path) return;
  const { sourceDocId, wikiText } = savedDoc.wikiOrigin;
  const src = docs.find(d => d.id === sourceDocId);
  if (!src) {
    savedDoc.wikiOrigin = undefined; // source gone — can't patch ever
    return;
  }
  try {
    let linkPath: string;
    if (src.path) {
      const srcDir = await dirname(src.path);
      linkPath = computeRelativePath(srcDir, savedDoc.path);
    } else {
      linkPath = savedDoc.path; // absolute; rewritten to relative on next source save
    }
    const escaped = wikiText.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(`\\[\\[(${escaped})(\\|[^\\]\\n]*)?\\]\\]`, "g");
    const isActive = src.id === activeDocId;
    const sourceContent = (isActive && editorView)
      ? editorView.state.doc.toString()
      : src.state.doc.toString();
    const newContent = sourceContent.replace(re, (_full, t, alias) => {
      const display = alias ? alias.slice(1) : t;
      return `[[${linkPath}|${display}]]`;
    });
    if (newContent !== sourceContent) {
      if (isActive && editorView) {
        editorView.dispatch({
          changes: { from: 0, to: editorView.state.doc.length, insert: newContent }
        });
      } else {
        src.state = src.state.update({
          changes: { from: 0, to: src.state.doc.length, insert: newContent }
        }).state;
      }
      if (src.path) {
        try {
          await writeTextFile(src.path, newContent);
          src.lastSavedContent = newContent;
        } catch (e) {
          console.error("Failed to auto-save source after wiki patch:", e);
        }
      }
      if (isActive) updateFileStatus();
    }
    savedDoc.wikiOrigin = undefined;
  } catch (e) {
    console.error("patchSourceDocAfterSave failed:", e);
  }
}

// During save, replace any absolute wiki link paths with paths relative to the
// save directory. Cleans up the [[/abs/path|name]] forms that were emitted
// while the source was still unsaved.
async function rewriteAbsoluteWikiLinks(content: string, savePath: string): Promise<string> {
  const dir = await dirname(savePath);
  const ABS_WIKI_RE = /\[\[((?:[a-zA-Z]:[/\\]|\/)[^\]|\n]+)(\|[^\]\n]+)?\]\]/g;
  return content.replace(ABS_WIKI_RE, (full, abs: string, alias?: string) => {
    try {
      const rel = computeRelativePath(dir, abs);
      if (!rel || rel.length >= abs.length) return full;
      return `[[${rel}${alias ?? ""}]]`;
    } catch {
      return full;
    }
  });
}

// Kept for backwards compat with existing call sites; now a no-op since
// patchSourceDocAfterSave handles the unsaved-source case directly.
async function processWikiOriginsTargeting(_sourceDoc: Doc) {
  return;
}

// Click handling in preview.
document.getElementById(previewWrapperId)?.addEventListener("click", async (e) => {
  const target = e.target as HTMLElement;
  const anchor = target.closest("a") as HTMLAnchorElement | null;
  if (!anchor) return;
  const href = anchor.getAttribute("href");
  if (!href) return;
  e.preventDefault();
  const wikiText = anchor.getAttribute("data-wiki-text");
  if (wikiText && activeDocId) {
    await followLink(href, { sourceDocId: activeDocId, wikiText });
  } else {
    await followLink(href);
  }
});

// Mark missing-file links in the preview so they read as Obsidian-style stubs.
async function annotateMissingLinks() {
  const wrap = document.getElementById(previewWrapperId);
  if (!wrap) return;
  const cur = activeDoc();
  if (!cur || !cur.path) return; // can't resolve relative without a saved path
  const anchors = wrap.querySelectorAll("a");
  for (const a of Array.from(anchors)) {
    const href = a.getAttribute("href");
    if (!href) continue;
    if (/^https?:\/\//i.test(href) || /^mailto:/i.test(href) || href.startsWith("#")) continue;
    const resolved = await resolveLocalLink(href);
    if (!resolved) continue;
    try {
      const has = await exists(resolved);
      if (!has) a.classList.add("link-missing");
    } catch { /* ignore */ }
  }
}

// Restore preview mode after init (must run after editorView exists)
if (localStorage.getItem("dryad-preview-mode") === "true") {
  setPreviewMode(true);
}

// =============================================
// Context menu
// =============================================
async function ctxCut() {
  if (!editorView) return;
  const sel = editorView.state.selection.main;
  if (sel.from === sel.to) return;
  const text = editorView.state.sliceDoc(sel.from, sel.to);
  try { await navigator.clipboard.writeText(text); } catch {}
  editorView.dispatch({ changes: { from: sel.from, to: sel.to, insert: "" } });
  editorView.focus();
}
async function ctxCopy() {
  if (!editorView) return;
  const sel = editorView.state.selection.main;
  if (sel.from === sel.to) return;
  const text = editorView.state.sliceDoc(sel.from, sel.to);
  try { await navigator.clipboard.writeText(text); } catch {}
  editorView.focus();
}
async function ctxPaste() {
  if (!editorView) return;
  // Try clipboard image first via Tauri (DOM clipboard.read() doesn't always have images).
  const dataUrl = await tryReadTauriClipboardImage();
  if (dataUrl) {
    const md = `![pasted](${dataUrl})`;
    const sel = editorView.state.selection.main;
    editorView.dispatch({
      changes: { from: sel.from, to: sel.to, insert: md },
      selection: { anchor: sel.from + md.length }
    });
    editorView.focus();
    return;
  }
  try {
    const text = await navigator.clipboard.readText();
    if (!text) return;
    const sel = editorView.state.selection.main;
    editorView.dispatch({
      changes: { from: sel.from, to: sel.to, insert: text },
      selection: { anchor: sel.from + text.length }
    });
  } catch (e) {
    console.error("Paste failed:", e);
  }
  editorView.focus();
}
function ctxWrapWiki() {
  if (!editorView) return;
  const sel = editorView.state.selection.main;
  if (sel.from === sel.to) return;
  const text = editorView.state.sliceDoc(sel.from, sel.to);
  const md = `[[${text}]]`;
  editorView.dispatch({
    changes: { from: sel.from, to: sel.to, insert: md },
    selection: { anchor: sel.from + md.length }
  });
  editorView.focus();
}
function ctxWrapWeb() {
  if (!editorView) return;
  const sel = editorView.state.selection.main;
  if (sel.from === sel.to) return;
  const text = editorView.state.sliceDoc(sel.from, sel.to);
  const url = prompt("URL:", "https://");
  if (!url) return;
  const md = `[${text}](${url})`;
  editorView.dispatch({
    changes: { from: sel.from, to: sel.to, insert: md },
    selection: { anchor: sel.from + md.length }
  });
  editorView.focus();
}
async function ctxInsertImage() {
  if (!editorView) return;
  try {
    const file = await open({
      multiple: false,
      filters: [{ name: "Images", extensions: ["png", "jpg", "jpeg", "gif", "webp", "bmp", "svg"] }]
    });
    if (!file || typeof file !== "string") return;
    const bytes = await readFile(file);
    const ext = (file.split(".").pop() || "png").toLowerCase();
    const mime = ext === "jpg" ? "image/jpeg" : ext === "svg" ? "image/svg+xml" : `image/${ext}`;
    const dataUrl = `data:${mime};base64,${bytesToBase64(bytes)}`;
    const name = file.split(/[/\\]/).pop() || "image";
    const md = `![${name}](${dataUrl})`;
    const sel = editorView.state.selection.main;
    editorView.dispatch({
      changes: { from: sel.from, to: sel.to, insert: md },
      selection: { anchor: sel.from + md.length }
    });
  } catch (e) {
    console.error("Insert image failed:", e);
  }
}

const contextMenuEl = document.getElementById("context-menu") as HTMLElement | null;

function showContextMenu(x: number, y: number) {
  if (!contextMenuEl) return;
  // Toggle disabled state on selection-only items
  const hasSel = !!editorView && editorView.state.selection.main.from !== editorView.state.selection.main.to;
  for (const item of Array.from(contextMenuEl.querySelectorAll(".ctx-item")) as HTMLElement[]) {
    const action = item.dataset.action || "";
    const requiresSel = ["cut", "copy", "highlight", "link-note", "link-web"].includes(action);
    item.classList.toggle("disabled", requiresSel && !hasSel);
  }
  contextMenuEl.hidden = false;
  // Position then clamp inside viewport
  contextMenuEl.style.left = `${x}px`;
  contextMenuEl.style.top = `${y}px`;
  const r = contextMenuEl.getBoundingClientRect();
  if (r.right > window.innerWidth) contextMenuEl.style.left = `${window.innerWidth - r.width - 4}px`;
  if (r.bottom > window.innerHeight) contextMenuEl.style.top = `${window.innerHeight - r.height - 4}px`;
}
function hideContextMenu() {
  if (contextMenuEl) contextMenuEl.hidden = true;
}

document.addEventListener("contextmenu", (e) => {
  const target = e.target as HTMLElement;
  // Only show inside the editor for now (preview/sidebar keep browser default).
  if (!target.closest(".cm-editor")) return;
  e.preventDefault();
  showContextMenu(e.clientX, e.clientY);
});

document.addEventListener("mousedown", (e) => {
  if (!contextMenuEl || contextMenuEl.hidden) return;
  if (!(e.target as HTMLElement).closest("#context-menu")) hideContextMenu();
});

contextMenuEl?.addEventListener("click", (e) => {
  const item = (e.target as HTMLElement).closest(".ctx-item") as HTMLElement | null;
  if (!item || item.classList.contains("disabled")) return;
  hideContextMenu();
  switch (item.dataset.action) {
    case "cut": ctxCut(); break;
    case "copy": ctxCopy(); break;
    case "paste": ctxPaste(); break;
    case "highlight": highlightSelection(); break;
    case "link-note": ctxWrapWiki(); break;
    case "link-web": ctxWrapWeb(); break;
    case "insert-image": ctxInsertImage(); break;
  }
});

// =============================================
// Keybind list UI
// =============================================
function renderKeybindList() {
  const list = document.getElementById("keybind-list");
  if (!list) return;
  list.innerHTML = "";
  actions.forEach(action => {
    const row = document.createElement("div");
    row.className = "keybind-row";
    const combo = getBinding(action.id);
    const display = combo ? formatComboForDisplay(combo) : "unbound";
    row.innerHTML = `
      <span class="keybind-label">${action.label}</span>
      <button class="keybind-key${combo ? "" : " unbound"}" data-action="${action.id}">${display}</button>
    `;
    const btn = row.querySelector("button") as HTMLButtonElement;
    btn.addEventListener("click", () => startRecordingKeybind(action.id, btn));
    list.appendChild(row);
  });
}

function startRecordingKeybind(actionId: string, btn: HTMLButtonElement) {
  isRecordingKeybind = true;
  btn.textContent = "press a key...";
  btn.classList.add("recording");

  const onKey = (ev: KeyboardEvent) => {
    ev.preventDefault();
    ev.stopPropagation();

    if (ev.key === "Escape") {
      cleanup();
      renderKeybindList();
      return;
    }
    if (ev.key === "Backspace") {
      // unbind
      keybindMap[actionId] = "";
      localStorage.setItem("dryad-keybinds", JSON.stringify(keybindMap));
      cleanup();
      renderKeybindList();
      return;
    }

    const combo = eventToCombo(ev);
    if (!combo) return; // pure modifier; keep listening

    // Check for collisions with other actions
    for (const a of actions) {
      if (a.id !== actionId && getBinding(a.id) === combo) {
        keybindMap[a.id] = ""; // clear the conflicting binding
      }
    }
    keybindMap[actionId] = combo;
    localStorage.setItem("dryad-keybinds", JSON.stringify(keybindMap));
    cleanup();
    renderKeybindList();
  };

  function cleanup() {
    isRecordingKeybind = false;
    window.removeEventListener("keydown", onKey, true);
  }

  window.addEventListener("keydown", onKey, true);
}

document.getElementById("btn-reset-keybinds")?.addEventListener("click", () => {
  keybindMap = {};
  localStorage.setItem("dryad-keybinds", JSON.stringify(keybindMap));
  renderKeybindList();
});

// =============================================
// Snippets / auto-replace
// =============================================
interface Snippet { trigger: string; replacement: string; }

const DEFAULT_SNIPPETS: Snippet[] = [
  { trigger: ";int",    replacement: "\\int_{|}^{} " },
  { trigger: ";sum",    replacement: "\\sum_{|}^{} " },
  { trigger: ";prod",   replacement: "\\prod_{|}^{} " },
  { trigger: ";frac",   replacement: "\\frac{|}{}" },
  { trigger: ";sqrt",   replacement: "\\sqrt{|}" },
  { trigger: ";lim",    replacement: "\\lim_{| \\to } " },
  { trigger: ";alpha",  replacement: "\\alpha|" },
  { trigger: ";beta",   replacement: "\\beta|" },
  { trigger: ";pi",     replacement: "\\pi|" },
  { trigger: ";math",   replacement: "$$|$$" },
];

function loadSnippets(): Snippet[] {
  const raw = localStorage.getItem("dryad-snippets");
  if (raw === null) {
    localStorage.setItem("dryad-snippets", JSON.stringify(DEFAULT_SNIPPETS));
    return DEFAULT_SNIPPETS.slice();
  }
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) return parsed.filter(s => typeof s?.trigger === "string" && typeof s?.replacement === "string");
  } catch { /* fall through */ }
  return [];
}

let snippets: Snippet[] = loadSnippets();

function saveSnippets() {
  localStorage.setItem("dryad-snippets", JSON.stringify(snippets));
}

function renderSnippetList() {
  const list = document.getElementById("snippet-list");
  if (!list) return;
  list.innerHTML = "";
  snippets.forEach((snip, idx) => {
    const row = document.createElement("div");
    row.className = "snippet-row";
    const head = document.createElement("div");
    head.className = "snippet-row-head";
    const trig = document.createElement("input");
    trig.type = "text";
    trig.className = "snippet-trigger";
    trig.placeholder = "trigger (e.g. ;int)";
    trig.value = snip.trigger;
    trig.spellcheck = false;
    const del = document.createElement("button");
    del.className = "snippet-delete";
    del.title = "Delete snippet";
    del.textContent = "×";
    head.appendChild(trig);
    head.appendChild(del);

    const repl = document.createElement("textarea");
    repl.className = "snippet-replacement";
    repl.placeholder = "replacement — use | for caret";
    repl.value = snip.replacement;
    repl.rows = 1;
    repl.spellcheck = false;

    trig.addEventListener("input", () => {
      snippets[idx].trigger = trig.value;
      saveSnippets();
    });
    repl.addEventListener("input", () => {
      snippets[idx].replacement = repl.value;
      saveSnippets();
    });
    del.addEventListener("click", () => {
      snippets.splice(idx, 1);
      saveSnippets();
      renderSnippetList();
    });

    row.appendChild(head);
    row.appendChild(repl);
    list.appendChild(row);
  });
}

document.getElementById("btn-add-snippet")?.addEventListener("click", () => {
  snippets.push({ trigger: "", replacement: "" });
  saveSnippets();
  renderSnippetList();
  const list = document.getElementById("snippet-list");
  const lastRow = list?.lastElementChild as HTMLElement | null;
  (lastRow?.querySelector("input.snippet-trigger") as HTMLInputElement | null)?.focus();
});

document.getElementById("btn-reset-snippets")?.addEventListener("click", () => {
  snippets = DEFAULT_SNIPPETS.slice();
  saveSnippets();
  renderSnippetList();
});

// Live Preview State Manager
let currentTheme = "light";
function applyThemePreview(val: string) {
  // Save layout values before any reset
  const padX = (document.getElementById("padding-x-slider") as HTMLInputElement)?.value || "60";
  const padY = (document.getElementById("padding-y-slider") as HTMLInputElement)?.value || "60";
  const fs = (document.getElementById("fontsize-slider") as HTMLInputElement)?.value || "18";
  const fontFam = document.documentElement.style.getPropertyValue("--font-family");

  const saved = JSON.parse(localStorage.getItem("savedThemes") || "{}");
  if (saved[val]) {
    applyCustomCSSVars(saved[val]);
  } else {
    document.documentElement.setAttribute("data-theme", val);
    document.documentElement.style.cssText = "";
  }

  // Always restore layout values — they are independent of color themes
  document.documentElement.style.setProperty("--editor-padding-x", `${padX}px`);
  document.documentElement.style.setProperty("--editor-padding-y", `${padY}px`);
  document.documentElement.style.setProperty("--font-size", `${fs}px`);
  if (fontFam) {
    document.documentElement.style.setProperty("--font-family", fontFam);
    // Note: We don't update --sidebar-font-family here to avoid jitter during preview
  }
}
function revertThemePreview() { applyThemePreview(currentTheme); }

function applyCustomCSSVars(vars: Record<string, string>) {
  document.documentElement.removeAttribute("data-theme");
  // Set what's defined.
  Object.entries(vars).forEach(([k, v]) => document.documentElement.style.setProperty(k, v));
  // If --accent-color isn't in the new vars, remove any inline override so it falls
  // back through the CSS cascade to var(--md-bold).
  if (!("--accent-color" in vars)) {
    document.documentElement.style.removeProperty("--accent-color");
  }
}

// Custom Dropdown Logic
function setupDropdown(dropdownId: string, selectedId: string, optionsId: string, onPreview: (val: string) => void, onSelect: (val: string) => void) {
  const dropdown = document.getElementById(dropdownId);
  const selected = document.getElementById(selectedId);
  const options = document.getElementById(optionsId);
  const parentGroup = dropdown?.closest('.settings-group') as HTMLElement;

  selected?.addEventListener("click", (e) => {
    e.stopPropagation();
    dropdown?.classList.toggle("open");
    if (dropdown?.classList.contains("open")) {
      activeInteractingElement = parentGroup; // mark for selective fade
    } else {
      activeInteractingElement = null;
    }
  });

  options?.addEventListener("mouseover", (e) => {
    const target = e.target as HTMLElement;
    if (target.tagName === "DIV") {
      const val = target.getAttribute("data-value");
      if (val) onPreview(val);
    }
  });
  
  options?.addEventListener("click", (e) => {
    const target = e.target as HTMLElement;
    if (target.tagName === "DIV") {
      e.stopPropagation();
      const val = target.getAttribute("data-value");
      const text = target.textContent;
      if (val && text && selected) {
        selected.textContent = text;
        onSelect(val);
      }
      dropdown?.classList.remove("open");
      activeInteractingElement = null;
    }
  });

  options?.addEventListener("mouseleave", () => revertThemePreview());

  document.addEventListener("click", (e) => {
    if (dropdown && !dropdown.contains(e.target as Node)) {
      dropdown.classList.remove("open");
      if (activeInteractingElement === parentGroup) activeInteractingElement = null;
    }
  });
}

function populateThemeDropdown() {
  const options = document.getElementById("theme-options");
  if (!options) return;
  const savedThemes = JSON.parse(localStorage.getItem("savedThemes") || "{}");
  let html = `
    <div data-value="faerie-light">Faerie Light</div>
    <div data-value="faerie-dark">Faerie Dark</div>
    <div data-value="nord">Nord</div>
    <div data-value="solarized">Solarized Dark</div>
  `;
  const builtins = ["light", "dark", "nord", "solarized", "faerie-light", "faerie-dark"];
  Object.keys(savedThemes).forEach(name => {
    if (!builtins.includes(name)) {
      html += `<div data-value="${name}">${name}</div>`;
    }
  });
  options.innerHTML = html;
}

populateThemeDropdown();

setupDropdown("theme-dropdown", "theme-selected", "theme-options", 
  (val) => { applyThemePreview(val); },
  (val) => { 
    currentTheme = val;
    applyThemePreview(val);
    localStorage.setItem("userTheme", val);
  }
);

// Sync sidebar font on initial load
const savedFont = localStorage.getItem("userFontFamily");
if (savedFont) {
  document.documentElement.style.setProperty("--font-family", savedFont);
  document.documentElement.style.setProperty("--sidebar-font-family", savedFont);
}

let currentFont = "JetBrains Mono";
function applyFontPreview(val: string) {
  if (val === "System") {
    document.documentElement.style.setProperty("--font-family", "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif");
  } else {
    // Load from Google Fonts if not already loaded
    const existing = document.querySelector(`link[data-font="${val}"]`);
    if (!existing && val !== "JetBrains Mono") {
      const link = document.createElement("link");
      link.rel = "stylesheet";
      link.setAttribute("data-font", val);
      link.href = `https://fonts.googleapis.com/css2?family=${val.replace(/\s+/g, '+')}&display=swap`;
      document.head.appendChild(link);
    }
    document.documentElement.style.setProperty("--font-family", `"${val}", monospace`);
  }
}
setupDropdown("font-dropdown", "font-selected", "font-options", 
  (val) => { applyFontPreview(val); },
  (val) => { 
    currentFont = val; 
    applyFontPreview(val); 
    document.documentElement.style.setProperty("--sidebar-font-family", `'${val}', monospace`);
    localStorage.setItem("userFontFamily", `'${val}', monospace`);
  }
);

// Layout sliders (with selective fade hooks)
const padXSlider = document.getElementById("padding-x-slider") as HTMLInputElement;
const padYSlider = document.getElementById("padding-y-slider") as HTMLInputElement;
const fsSlider = document.getElementById("fontsize-slider") as HTMLInputElement;

[padXSlider, padYSlider, fsSlider].forEach(slider => {
  slider?.addEventListener("mousedown", () => {
    activeInteractingElement = slider.closest('.settings-group') as HTMLElement;
  });
  document.addEventListener("mouseup", () => {
    if (activeInteractingElement === slider?.closest('.settings-group')) {
      activeInteractingElement = null;
    }
  });
});

padXSlider?.addEventListener("input", () => document.documentElement.style.setProperty("--editor-padding-x", `${padXSlider.value}px`));
padYSlider?.addEventListener("input", () => document.documentElement.style.setProperty("--editor-padding-y", `${padYSlider.value}px`));
fsSlider?.addEventListener("input", () => document.documentElement.style.setProperty("--font-size", `${fsSlider.value}px`));

// Highlight speed slider
const highlightSpeedSlider = document.getElementById("highlight-speed-slider") as HTMLInputElement | null;
if (highlightSpeedSlider) {
  const stored = localStorage.getItem("dryad-highlight-speed");
  if (stored) {
    highlightSpeedSlider.value = stored;
    document.documentElement.style.setProperty("--highlight-speed", `${stored}s`);
  }
  highlightSpeedSlider.addEventListener("input", () => {
    document.documentElement.style.setProperty("--highlight-speed", `${highlightSpeedSlider.value}s`);
    localStorage.setItem("dryad-highlight-speed", highlightSpeedSlider.value);
  });
}

document.getElementById("btn-load-local-font")?.addEventListener("click", async () => {
  try {
    const file = await open({
      multiple: false,
      filters: [{ name: "Fonts", extensions: ["ttf", "otf", "woff", "woff2"] }]
    });
    if (file && typeof file === "string") {
      const assetUrl = convertFileSrc(file);
      const fontName = file.split(/[/\\]/).pop()?.split('.')[0] || "CustomLocalFont";
      const newStyle = document.createElement('style');
      newStyle.appendChild(document.createTextNode(`@font-face { font-family: "${fontName}"; src: url("${assetUrl}"); }`));
      document.head.appendChild(newStyle);
      applyFontPreview(fontName);
      currentFont = fontName;
      const sel = document.getElementById("font-selected");
      if(sel) sel.textContent = fontName;
    }
  } catch (e) { console.error(e); }
});

// Recent Files
document.getElementById("btn-clear-history")?.addEventListener("click", () => {
  localStorage.removeItem("recentFiles");
  syncRecentFilesToFile();
  renderRecentFiles();
});

function updateRecentFiles(path: string) {
  let recents = JSON.parse(localStorage.getItem("recentFiles") || "[]") as string[];
  recents = recents.filter(p => p !== path);
  recents.unshift(path);
  if (recents.length > 5) recents.pop();
  localStorage.setItem("recentFiles", JSON.stringify(recents));
  syncRecentFilesToFile();
  renderRecentFiles();
}

function renderRecentFiles() {
  const list = document.getElementById("recent-files");
  if (!list) return;
  const recents = JSON.parse(localStorage.getItem("recentFiles") || "[]") as string[];
  if (recents.length === 0) {
    list.innerHTML = `<li class="empty-state">No recent files</li>`;
    return;
  }
  list.innerHTML = "";
  recents.forEach(path => {
    const li = document.createElement("li");
    li.textContent = path.split(/[/\\]/).pop() || path;
    li.title = path;
    li.addEventListener("click", async () => {
      await openPathInTab(path);
      closeSidebar();
    });
    list.appendChild(li);
  });
}
renderRecentFiles();

// ============================================
// THEME BUILDER OVERHAUL
// ============================================
let customVars = JSON.parse(localStorage.getItem("customTheme") || "{}") as Record<string, string>;

const themeFields = [
  { id: "--bg-color", label: "Background" },
  { id: "--text-color", label: "Base Text" },
  { id: "--md-heading", label: "Headings" },
  { id: "--md-bold", label: "Bold Text" },
  { id: "--md-italic", label: "Italic Text" },
  { id: "--md-code", label: "Inline Code" },
  { id: "--highlight-c1", label: "Highlight Color 1" },
  { id: "--highlight-c2", label: "Highlight Color 2" },
  { id: "--highlight-c3", label: "Highlight Color 3" },
  { id: "--highlight-c4", label: "Highlight Color 4" },
  { id: "--highlight-c5", label: "Highlight Color 5" },
];

const pickerModal = document.createElement("div");
pickerModal.className = "inline-color-picker fade-target";
pickerModal.innerHTML = `
  <canvas id="color-wheel" width="160" height="160"></canvas>
  <div class="hex-input-wrapper">
    <span>#</span>
    <input type="text" id="hex-input" maxlength="6" />
  </div>
  <input type="range" id="brightness-slider" min="0" max="100" value="100" class="styled-slider" />
  <div class="color-suggestions" id="color-suggestions"></div>
  <label class="picker-accent-toggle toggle-row">
    <span>Set as accent</span>
    <input type="checkbox" id="picker-accent-toggle" />
  </label>
`;

let activeColorField: string | null = null;
let pickerCtx: CanvasRenderingContext2D | null = null;

function hsvToRgb(h: number, s: number, v: number) {
  let r=0, g=0, b=0, i, f, p, q, t;
  i = Math.floor(h * 6); f = h * 6 - i; p = v * (1 - s); q = v * (1 - f * s); t = v * (1 - (1 - f) * s);
  switch (i % 6) {
    case 0: r = v, g = t, b = p; break;
    case 1: r = q, g = v, b = p; break;
    case 2: r = p, g = v, b = t; break;
    case 3: r = p, g = q, b = v; break;
    case 4: r = t, g = p, b = v; break;
    case 5: r = v, g = p, b = q; break;
  }
  return [Math.round(r * 255), Math.round(g * 255), Math.round(b * 255)];
}
function rgbToHex(r: number, g: number, b: number) { return "#" + ((1 << 24) + (r << 16) + (g << 8) + b).toString(16).slice(1); }
function hexToRgb(hex: string) {
  const result = /^#?([a-f\d]{2})([a-f\d]{2})([a-f\d]{2})$/i.exec(hex);
  return result ? [parseInt(result[1], 16), parseInt(result[2], 16), parseInt(result[3], 16)] : [0,0,0];
}

function renderThemeBuilder() {
  const listContainer = document.getElementById("theme-field-list");
  if (!listContainer) return;
  listContainer.innerHTML = "";
  
  // ensure customVars has defaults if empty
  if (Object.keys(customVars).length === 0) {
    const style = getComputedStyle(document.documentElement);
    themeFields.forEach(f => customVars[f.id] = style.getPropertyValue(f.id).trim());
  }
  
  themeFields.forEach(field => {
    const row = document.createElement("div");
    row.className = "theme-field-row";
    row.id = `row-${field.id}`;
    row.innerHTML = `<span>${field.label}</span><div class="theme-swatch" id="swatch-${field.id}" style="background-color: ${customVars[field.id]}"></div>`;
    
    row.querySelector(".theme-swatch")?.addEventListener("click", () => {
      if (activeColorField === field.id && pickerModal.classList.contains("open")) {
        pickerModal.classList.remove("open");
        activeColorField = null;
        activeInteractingElement = null; // stop fading
      } else {
        row.after(pickerModal);
        pickerModal.classList.add("open");
        activeColorField = field.id;
        activeInteractingElement = pickerModal; // trigger selective fade for picker
        initColorWheel(); // re-draw
        syncAccentToggleState();
      }
    });
    listContainer.appendChild(row);
  });
}

function initColorWheel() {
  const canvas = document.getElementById("color-wheel") as HTMLCanvasElement;
  pickerCtx = canvas.getContext("2d");
  const radius = canvas.width / 2;
  const slider = document.getElementById("brightness-slider") as HTMLInputElement;
  const hexInput = document.getElementById("hex-input") as HTMLInputElement;
  
  function drawWheel() {
    const v = parseInt(slider.value) / 100;
    const imageData = pickerCtx!.createImageData(canvas.width, canvas.height);
    for (let y = 0; y < canvas.height; y++) {
      for (let x = 0; x < canvas.width; x++) {
        const dx = x - radius;
        const dy = y - radius;
        const dist = Math.sqrt(dx*dx + dy*dy);
        if (dist <= radius) {
          const angle = Math.atan2(dy, dx);
          const hue = (angle + Math.PI) / (Math.PI * 2);
          const sat = dist / radius;
          const [r,g,b] = hsvToRgb(hue < 0 ? hue + 1 : hue, sat, v);
          const idx = (y * canvas.width + x) * 4;
          imageData.data[idx] = r;
          imageData.data[idx+1] = g;
          imageData.data[idx+2] = b;
          imageData.data[idx+3] = 255;
        }
      }
    }
    pickerCtx!.putImageData(imageData, 0, 0);
  }
  
  drawWheel();
  
  let lastX = radius, lastY = radius;
  function pickColor(x: number, y: number) {
    lastX = x; lastY = y;
    const pixel = pickerCtx!.getImageData(x, y, 1, 1).data;
    if (pixel[3] === 0) return;
    const hex = rgbToHex(pixel[0], pixel[1], pixel[2]);
    applyColorToActive(hex);
    if (document.activeElement !== hexInput) hexInput.value = hex.toUpperCase();
  }
  
  hexInput.addEventListener("input", () => {
    let val = hexInput.value.replace(/[^0-9A-Fa-f]/g, "");
    if (val.length === 6) {
      applyColorToActive("#" + val.toLowerCase());
    }
  });
  
  let isDraggingWheel = false;
  canvas.onmousedown = (e) => {
    isDraggingWheel = true;
    activeInteractingElement = pickerModal;
    isMouseDown = true;
    const rect = canvas.getBoundingClientRect();
    pickColor(e.clientX - rect.left, e.clientY - rect.top);

    const onMove = (ev: MouseEvent) => {
      if (!isDraggingWheel) return;
      const r = canvas.getBoundingClientRect();
      pickColor(ev.clientX - r.left, ev.clientY - r.top);
    };
    const onUp = () => {
      isDraggingWheel = false;
      isMouseDown = false;
      document.removeEventListener("mousemove", onMove);
      document.removeEventListener("mouseup", onUp);
    };
    document.addEventListener("mousemove", onMove);
    document.addEventListener("mouseup", onUp);
  };

  slider.removeEventListener("input", drawWheel);
  slider.addEventListener("input", () => {
    drawWheel();
    pickColor(lastX, lastY);
  });
  
  // Smart Dynamic Suggestions
  const bgStr = customVars["--bg-color"] || "#ffffff";
  const textStr = customVars["--text-color"] || "#333333";
  const bg = hexToRgb(bgStr);
  const txt = hexToRgb(textStr);
  
  const container = document.getElementById("color-suggestions");
  if (container) {
    container.innerHTML = "";
    // provide bg, text, a complement of bg, and analogous of text
    const hexes = [
      bgStr, textStr,
      rgbToHex(255-bg[0], 255-bg[1], 255-bg[2]),
      rgbToHex(Math.min(255, txt[0]+60), Math.max(0, txt[1]-40), txt[2])
    ];
    // filter duplicates
    const uniqueHexes = [...new Set(hexes)];
    
    uniqueHexes.forEach(hex => {
      const swatch = document.createElement("div");
      swatch.className = "color-swatch";
      swatch.style.backgroundColor = hex;
      swatch.addEventListener("click", () => applyColorToActive(hex));
      container.appendChild(swatch);
    });
  }

  canvas.onmousedown = (e) => {
    const rect = canvas.getBoundingClientRect();
    pickColor(e.clientX - rect.left, e.clientY - rect.top);
    canvas.onmousemove = (e2) => pickColor(e2.clientX - rect.left, e2.clientY - rect.top);
  };
  document.onmouseup = () => { canvas.onmousemove = null; };
}

function applyColorToActive(hex: string) {
  if (!activeColorField) return;
  customVars[activeColorField] = hex;
  // If "Set as accent" is checked for the active field, mirror to --accent-color too.
  const accentToggle = document.getElementById("picker-accent-toggle") as HTMLInputElement | null;
  if (accentToggle?.checked) {
    customVars["--accent-color"] = hex;
  }
  applyCustomCSSVars(customVars);
  const swatch = document.getElementById(`swatch-${activeColorField}`);
  if (swatch) swatch.style.backgroundColor = hex;
}

function syncAccentToggleState() {
  const accentToggle = document.getElementById("picker-accent-toggle") as HTMLInputElement | null;
  if (!accentToggle || !activeColorField) return;
  // If no explicit accent, treat --md-bold as the implicit accent (matches CSS fallback).
  const explicitAccent = customVars["--accent-color"];
  const effectiveAccent = explicitAccent || customVars["--md-bold"];
  const fieldVal = customVars[activeColorField];
  accentToggle.checked = !!(effectiveAccent && fieldVal
    && effectiveAccent.toLowerCase() === fieldVal.toLowerCase());
  accentToggle.onchange = () => {
    if (!activeColorField) return;
    if (accentToggle.checked) {
      customVars["--accent-color"] = customVars[activeColorField];
    } else {
      delete customVars["--accent-color"];
    }
    applyCustomCSSVars(customVars);
  };
}

function attachSaveThemeListener() {
  document.getElementById("btn-save-custom-theme")?.addEventListener("click", () => {
    const saveArea = document.getElementById("theme-save-area");
    if (!saveArea) return;
    
    saveArea.innerHTML = `<input type="text" id="theme-name-input" class="styled-input" placeholder="Theme Name..." />`;
    const input = document.getElementById("theme-name-input") as HTMLInputElement;
    
    let defaultName = currentTheme;
    const builtins = ["faerie-light", "faerie-dark", "nord", "solarized"];
    if (builtins.includes(currentTheme)) {
      defaultName = `${currentTheme}-custom`;
      const saved = JSON.parse(localStorage.getItem("savedThemes") || "{}");
      let i = 2;
      let tryName = defaultName;
      while(saved[tryName]) {
        tryName = `${defaultName}-${i}`;
        i++;
      }
      defaultName = tryName;
    }
    input.value = defaultName;
    input.focus();
    
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        const saved = JSON.parse(localStorage.getItem("savedThemes") || "{}");
        const finalName = input.value.trim() || defaultName;
        saved[finalName] = { ...customVars };
        localStorage.setItem("savedThemes", JSON.stringify(saved));
        syncThemesToFile();
        
        populateThemeDropdown();
        const sel = document.getElementById("theme-selected");
        if (sel) sel.textContent = finalName;
        currentTheme = finalName;
        document.getElementById("theme-builder-title")!.textContent = `Edit Theme (${currentTheme})`;
        
        saveArea.innerHTML = `<button id="btn-save-custom-theme" class="sidebar-btn">Saved!</button>`;
        setTimeout(() => {
          if (document.getElementById("btn-save-custom-theme")) {
            document.getElementById("btn-save-custom-theme")!.textContent = "Save Theme";
          }
        }, 1500);
        attachSaveThemeListener(); 
      }
    });
  });
}
attachSaveThemeListener();

document.getElementById("btn-edit-json")?.addEventListener("click", () => {
  if (!editorView) return;
  const btn = document.getElementById("btn-edit-json")!;
  if (!isEditingSettings) {
    isEditingSettings = true;
    previousDocContent = editorView.state.doc.toString();
    
    const padX = document.documentElement.style.getPropertyValue("--editor-padding-x").replace("px", "") || "60";
    const padY = document.documentElement.style.getPropertyValue("--editor-padding-y").replace("px", "") || "60";
    const fs = document.documentElement.style.getPropertyValue("--font-size").replace("px", "") || "18";
    
    const computed = getComputedStyle(document.documentElement);
    let activeColors: Record<string, string> = {};
    themeFields.forEach(f => {
      activeColors[f.id] = computed.getPropertyValue(f.id).trim();
    });
    // Expose accent in the JSON so users can edit it directly. If they remove it, accent
    // falls back to --md-bold via the CSS cascade.
    activeColors["--accent-color"] = computed.getPropertyValue("--accent-color").trim();

    const settings = {
      name: currentTheme,
      font: currentFont,
      paddingX: parseInt(padX),
      paddingY: parseInt(padY),
      fontSize: parseInt(fs),
      colors: activeColors
    };
    
    editorView.dispatch({
      changes: {from: 0, to: previousDocContent.length, insert: JSON.stringify(settings, null, 2)}
    });
    btn.textContent = "Close Settings (Return to File)";
    closeSidebar();
  } else {
    // Save current theme colors before exiting
    try {
      const text = editorView.state.doc.toString();
      const settings = JSON.parse(text);
      if (settings.colors && settings.name) {
        const builtins = ["faerie-light", "faerie-dark", "nord", "solarized"];
        if (!builtins.includes(settings.name)) {
          const saved = JSON.parse(localStorage.getItem("savedThemes") || "{}");
          saved[settings.name] = settings.colors;
          localStorage.setItem("savedThemes", JSON.stringify(saved));
          syncThemesToFile();
          populateThemeDropdown();
          currentTheme = settings.name;
          const sel = document.getElementById("theme-selected");
          if (sel) sel.textContent = settings.name;
        }
      }
    } catch(e) {}

    isEditingSettings = false;
    editorView.dispatch({
      changes: {from: 0, to: editorView.state.doc.length, insert: previousDocContent}
    });
    btn.textContent = "Edit Settings (JSON)";
    closeSidebar();
  }
});

// System theme auto-detection
(function detectSystemTheme() {
  const faerieLightColors: Record<string, string> = {
    "--bg-color": "#ffffff",
    "--text-color": "#575757",
    "--md-heading": "#4d4d4d",
    "--md-bold": "#253e91",
    "--md-italic": "#557cc2",
    "--md-code": "#c4854d",
    "--md-bg-code": "#f5f5f5"
  };
  const faerieDarkColors: Record<string, string> = {
    "--bg-color": "#000000",
    "--text-color": "#b8b2a1",
    "--md-heading": "#babddb",
    "--md-bold": "#7186db",
    "--md-italic": "#86d3db",
    "--md-code": "#db8028",
    "--md-bg-code": "#2a2a2a"
  };

  // Register built-in faerie themes in savedThemes so they can be selected
  const saved = JSON.parse(localStorage.getItem("savedThemes") || "{}");
  saved["faerie-light"] = faerieLightColors;
  saved["faerie-dark"] = faerieDarkColors;
  localStorage.setItem("savedThemes", JSON.stringify(saved));
  syncThemesToFile();
  populateThemeDropdown();

  // On first launch (no theme preference saved), auto-detect
  if (!localStorage.getItem("userTheme")) {
    const isDark = window.matchMedia("(prefers-color-scheme: dark)").matches;
    const themeName = isDark ? "faerie-dark" : "faerie-light";
    currentTheme = themeName;
    applyThemePreview(themeName);
    const sel = document.getElementById("theme-selected");
    if (sel) sel.textContent = themeName;

    // Apply default paddings and font size
    document.documentElement.style.setProperty("--editor-padding-x", "120px");
    document.documentElement.style.setProperty("--editor-padding-y", "100px");
    document.documentElement.style.setProperty("--font-size", "30px");
    (document.getElementById("padding-x-slider") as HTMLInputElement).value = "120";
    (document.getElementById("padding-y-slider") as HTMLInputElement).value = "100";
    (document.getElementById("fontsize-slider") as HTMLInputElement).value = "30";

    localStorage.setItem("userTheme", themeName);
  } else {
    const themeName = localStorage.getItem("userTheme")!;
    currentTheme = themeName;
    applyThemePreview(themeName);
    const sel = document.getElementById("theme-selected");
    if (sel) sel.textContent = themeName;
  }
})();

// =============================================
// Find / Replace bar
// =============================================
const findBar = document.getElementById("find-bar") as HTMLDivElement | null;
const findInput = document.getElementById("find-input") as HTMLInputElement | null;
const findInputWrap = findBar?.querySelector(".find-input-wrap") as HTMLDivElement | null;
const findCountEl = document.getElementById("find-count") as HTMLSpanElement | null;
const findCaseBtn = document.getElementById("find-case");
const findWordBtn = document.getElementById("find-word");
const findRegexBtn = document.getElementById("find-regex");
const findPrevBtn = document.getElementById("find-prev");
const findNextBtn = document.getElementById("find-next");
const findReplaceToggleBtn = document.getElementById("find-replace-toggle");
const findCloseBtn = document.getElementById("find-close");
const findReplaceRow = findBar?.querySelector(".find-replace-row") as HTMLDivElement | null;
const replaceInput = document.getElementById("replace-input") as HTMLInputElement | null;
const replaceOneBtn = document.getElementById("replace-one");
const replaceAllBtn = document.getElementById("replace-all");

const findOpts = { caseSensitive: false, wholeWord: false, regexp: false };
let findOpen = false;
let findReplaceVisible = false;
let findCloseTimer: ReturnType<typeof setTimeout> | null = null;

function buildFindQuery(): SearchQuery {
  return new SearchQuery({
    search: findInput?.value ?? "",
    caseSensitive: findOpts.caseSensitive,
    wholeWord: findOpts.wholeWord,
    regexp: findOpts.regexp,
    replace: replaceInput?.value ?? "",
  });
}

function applyFindQuery() {
  if (!editorView) return;
  editorView.dispatch({ effects: setSearchQuery.of(buildFindQuery()) });
  updateFindCount();
}

function updateFindCount() {
  if (!editorView || !findCountEl || !findInputWrap) return;
  const q = getSearchQuery(editorView.state);
  if (!q.search) {
    findCountEl.textContent = "";
    findCountEl.classList.remove("no-match");
    findInputWrap.classList.remove("no-match");
    return;
  }
  if (!q.valid) {
    findCountEl.textContent = "bad regex";
    findCountEl.classList.add("no-match");
    findInputWrap.classList.add("no-match");
    return;
  }
  let total = 0;
  let active = -1;
  const sel = editorView.state.selection.main;
  try {
    const cur = q.getCursor(editorView.state) as Iterator<{ from: number; to: number }>;
    let res = cur.next();
    while (!res.done) {
      if (res.value.from === sel.from && res.value.to === sel.to) active = total;
      total++;
      res = cur.next();
    }
  } catch {
    // ignore — invalid query handled via q.valid above
  }
  if (total === 0) {
    findCountEl.textContent = "No results";
    findCountEl.classList.add("no-match");
    findInputWrap.classList.add("no-match");
  } else {
    findCountEl.textContent = active >= 0 ? `${active + 1} of ${total}` : `${total} matches`;
    findCountEl.classList.remove("no-match");
    findInputWrap.classList.remove("no-match");
  }
}

function setReplaceVisible(visible: boolean) {
  findReplaceVisible = visible;
  if (findReplaceRow) findReplaceRow.hidden = !visible;
  findReplaceToggleBtn?.classList.toggle("active", visible);
}

function openFind(withReplace = false) {
  if (!findBar || !editorView) return;
  if (findCloseTimer) { clearTimeout(findCloseTimer); findCloseTimer = null; }
  findBar.hidden = false;
  // Force layout so the transition runs from the hidden transform.
  void findBar.offsetWidth;
  findBar.classList.add("show");
  findOpen = true;
  setReplaceVisible(withReplace);

  // Pre-fill from current selection if it's a single non-empty range.
  const sel = editorView.state.selection.main;
  if (findInput && sel.from !== sel.to) {
    const text = editorView.state.sliceDoc(sel.from, sel.to);
    if (!text.includes("\n")) findInput.value = text;
  }
  findInput?.focus();
  findInput?.select();
  applyFindQuery();
}

function closeFind() {
  if (!findBar || !editorView) return;
  findBar.classList.remove("show");
  findOpen = false;
  // Clear search highlights.
  editorView.dispatch({ effects: setSearchQuery.of(new SearchQuery({ search: "" })) });
  findCloseTimer = setTimeout(() => {
    if (!findOpen && findBar) findBar.hidden = true;
    findCloseTimer = null;
  }, 220);
  editorView.focus();
}

findInput?.addEventListener("input", applyFindQuery);
replaceInput?.addEventListener("input", applyFindQuery);

findInput?.addEventListener("keydown", (e) => {
  if (e.key === "Escape") { e.preventDefault(); closeFind(); return; }
  if (e.key === "Enter") {
    e.preventDefault();
    if (!editorView) return;
    if (e.shiftKey) cmFindPrevious(editorView);
    else cmFindNext(editorView);
  }
});
replaceInput?.addEventListener("keydown", (e) => {
  if (e.key === "Escape") { e.preventDefault(); closeFind(); return; }
  if (e.key === "Enter") {
    e.preventDefault();
    if (!editorView) return;
    if (e.shiftKey) cmReplaceAll(editorView);
    else cmReplaceNext(editorView);
  }
});

function wireToggle(btn: HTMLElement | null, key: keyof typeof findOpts) {
  if (!btn) return;
  btn.addEventListener("click", () => {
    findOpts[key] = !findOpts[key];
    btn.classList.toggle("active", findOpts[key]);
    applyFindQuery();
    findInput?.focus();
  });
}
wireToggle(findCaseBtn, "caseSensitive");
wireToggle(findWordBtn, "wholeWord");
wireToggle(findRegexBtn, "regexp");

findPrevBtn?.addEventListener("click", () => {
  if (editorView) cmFindPrevious(editorView);
  findInput?.focus();
});
findNextBtn?.addEventListener("click", () => {
  if (editorView) cmFindNext(editorView);
  findInput?.focus();
});
findReplaceToggleBtn?.addEventListener("click", () => {
  setReplaceVisible(!findReplaceVisible);
  if (findReplaceVisible) replaceInput?.focus();
  else findInput?.focus();
});
findCloseBtn?.addEventListener("click", closeFind);
replaceOneBtn?.addEventListener("click", () => {
  if (editorView) cmReplaceNext(editorView);
});
replaceAllBtn?.addEventListener("click", () => {
  if (editorView) cmReplaceAll(editorView);
});
