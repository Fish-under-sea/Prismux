import "@prismux/client-runtime/assembly-highlighting";
import type { DiffsHighlighter, HighlighterTypes, SupportedLanguages } from "@pierre/diffs";
import { setCustomExtension } from "@pierre/diffs/utils/getFiletypeFromFileName";

import { DIFF_THEME_NAMES } from "./diffThemeNames";

// Highlights has no lexer for these dialects, so they use their base language's.
// Register eagerly via the zero-dependency subpath so synchronous `getFiletypeFromFileName`
// calls work before the heavy highlighter runtime loads.
setCustomExtension("luau", "lua");
setCustomExtension("xsl", "xml");
setCustomExtension("xslt", "xml");

/**
 * Highlights' hand-written WASM lexers tokenize large files 10-40x faster than
 * Shiki and never backtrack like Shiki's JS regex engine. Only one highlighter
 * type can be active per thread, so every creation site must pass this value.
 */
export const PREFERRED_HIGHLIGHTER: HighlighterTypes = "highlights";

type PierreDiffsModule = typeof import("@pierre/diffs");

let pierreDiffsModulePromise: Promise<PierreDiffsModule> | null = null;

function loadPierreDiffs(): Promise<PierreDiffsModule> {
  if (pierreDiffsModulePromise) return pierreDiffsModulePromise;
  pierreDiffsModulePromise = Promise.all([import("./readableSyntaxTheme"), import("@pierre/diffs")])
    .then(([, diffs]) => diffs)
    .catch((error) => {
      pierreDiffsModulePromise = null;
      throw error;
    });
  return pierreDiffsModulePromise;
}

const highlighterPromiseCache = new Map<string, Promise<DiffsHighlighter>>();

type IncrementalHighlightingModule = typeof import("./incrementalHighlighting");
let incrementalHighlightingPromise: Promise<IncrementalHighlightingModule> | null = null;

function loadIncrementalHighlighting(): Promise<IncrementalHighlightingModule> {
  incrementalHighlightingPromise ??= import("./incrementalHighlighting").catch((error) => {
    incrementalHighlightingPromise = null;
    throw error;
  });
  return incrementalHighlightingPromise;
}

export interface SyntaxHighlightingRuntime {
  readonly highlighter: DiffsHighlighter;
  readonly highlightCodeToHast: IncrementalHighlightingModule["highlightCodeToHast"];
  readonly createIncrementalHighlightedDocument: IncrementalHighlightingModule["createIncrementalHighlightedDocument"];
}

const highlightingRuntimePromiseCache = new Map<string, Promise<SyntaxHighlightingRuntime>>();

export function getSyntaxHighlighterPromise(language: string): Promise<DiffsHighlighter> {
  const cached = highlighterPromiseCache.get(language);
  if (cached) return cached;

  const promise = loadPierreDiffs()
    .then(({ getSharedHighlighter }) =>
      getSharedHighlighter({
        // Both palettes, so switching appearance never needs a new highlighter.
        themes: Object.values(DIFF_THEME_NAMES),
        langs: [language as SupportedLanguages],
        preferredHighlighter: PREFERRED_HIGHLIGHTER,
      }),
    )
    .catch((error) => {
      if (language === "text") {
        highlighterPromiseCache.delete(language);
        throw error;
      }
      return getSyntaxHighlighterPromise("text");
    });
  highlighterPromiseCache.set(language, promise);
  return promise;
}

export function getSyntaxHighlightingRuntimePromise(
  language: string,
): Promise<SyntaxHighlightingRuntime> {
  const cached = highlightingRuntimePromiseCache.get(language);
  if (cached) return cached;

  const promise = Promise.all([
    getSyntaxHighlighterPromise(language),
    loadIncrementalHighlighting(),
  ])
    .then(([highlighter, mod]) => ({
      highlighter,
      highlightCodeToHast: mod.highlightCodeToHast,
      createIncrementalHighlightedDocument: mod.createIncrementalHighlightedDocument,
    }))
    .catch((error) => {
      highlightingRuntimePromiseCache.delete(language);
      throw error;
    });
  highlightingRuntimePromiseCache.set(language, promise);
  return promise;
}
