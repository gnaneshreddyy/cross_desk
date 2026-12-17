import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

// The backend runs on :4000. Proxying keeps the browser on a single origin,
// so REST calls and the Socket.IO connection need no CORS setup.
const backend = process.env.API_URL ?? "http://localhost:4000";

export default defineConfig({
  resolve: {
    // y-monaco imports "monaco-editor/esm/vs/...", a path that newer monaco-editor
    // package exports no longer expose. Point it at the same files our code uses.
    alias: [{ find: /^monaco-editor\/esm\/vs\/(.*)$/, replacement: fileURLToPath(new URL("./node_modules/monaco-editor/esm/vs/$1", import.meta.url)) }],
    dedupe: ["yjs", "monaco-editor"]
  },
  server: {
    port: 5173,
    host: true,
    proxy: {
      "/api": { target: backend, changeOrigin: true, rewrite: (path) => path.replace(/^\/api/, "") },
      "/socket.io": { target: backend, ws: true, changeOrigin: true }
    }
  }
});
