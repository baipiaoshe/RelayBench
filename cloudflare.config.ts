import { defineConfig, bindings } from "cf/config";
export default defineConfig({
  worker: {
    name: "relaybench",
    compatibilityDate: "2026-06-01",
    entrypoint: "./worker.js",
    env: { DB: bindings.d1({ name: "relaybench" }) },
  },
});
