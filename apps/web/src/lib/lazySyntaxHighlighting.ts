import type { DiffsHighlighter } from "@pierre/diffs";

import type { SyntaxHighlightingRuntime } from "./syntaxHighlighting";

type SyntaxHighlightingModule = typeof import("./syntaxHighlighting");

let modulePromise: Promise<SyntaxHighlightingModule> | null = null;

function loadSyntaxHighlighting(): Promise<SyntaxHighlightingModule> {
  modulePromise ??= import("./syntaxHighlighting").catch((error) => {
    modulePromise = null;
    throw error;
  });
  return modulePromise;
}

const highlighterPromiseCache = new Map<string, Promise<DiffsHighlighter>>();
const runtimePromiseCache = new Map<string, Promise<SyntaxHighlightingRuntime>>();

/** Lazy-loads `@pierre/diffs` + WASM lexers on first code block without pulling diffs into initial route chunks. */
export function getLazySyntaxHighlighterPromise(language: string): Promise<DiffsHighlighter> {
  const cached = highlighterPromiseCache.get(language);
  if (cached) return cached;
  const promise = loadSyntaxHighlighting()
    .then((mod) => mod.getSyntaxHighlighterPromise(language))
    .catch((error) => {
      highlighterPromiseCache.delete(language);
      throw error;
    });
  highlighterPromiseCache.set(language, promise);
  return promise;
}

export function getLazySyntaxHighlightingRuntimePromise(
  language: string,
): Promise<SyntaxHighlightingRuntime> {
  const cached = runtimePromiseCache.get(language);
  if (cached) return cached;
  const promise = loadSyntaxHighlighting()
    .then((mod) => mod.getSyntaxHighlightingRuntimePromise(language))
    .catch((error) => {
      runtimePromiseCache.delete(language);
      throw error;
    });
  runtimePromiseCache.set(language, promise);
  return promise;
}
