// Monaco runs language services in web workers; Vite bundles each one via `?worker`.
import * as monaco from "monaco-editor";
import EditorWorker from "monaco-editor/editor/editor.worker?worker";
import JsonWorker from "monaco-editor/language/json/json.worker?worker";
import CssWorker from "monaco-editor/language/css/css.worker?worker";
import HtmlWorker from "monaco-editor/language/html/html.worker?worker";
import TsWorker from "monaco-editor/language/typescript/ts.worker?worker";

self.MonacoEnvironment = {
  getWorker(_workerId, label) {
    switch (label) {
      case "json":
        return new JsonWorker();
      case "css":
      case "scss":
      case "less":
        return new CssWorker();
      case "html":
      case "handlebars":
      case "razor":
        return new HtmlWorker();
      case "typescript":
      case "javascript":
        return new TsWorker();
      default:
        return new EditorWorker();
    }
  }
};

export const LANGUAGES = ["typescript", "javascript", "python", "java", "go", "rust", "cpp", "csharp", "html", "css", "json", "markdown", "sql", "plaintext"];

export function monacoLanguage(language: string) {
  const id = language.toLowerCase();
  return monaco.languages.getLanguages().some((l) => l.id === id) ? id : "plaintext";
}

export function editorTheme() {
  return window.matchMedia("(prefers-color-scheme: dark)").matches ? "vs-dark" : "vs";
}

export { monaco };
