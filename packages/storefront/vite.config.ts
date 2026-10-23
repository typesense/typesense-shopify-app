import { defineConfig } from "vite";

// the theme app extension serves its assets under fixed names
export default defineConfig({
  root: import.meta.dirname,
  build: {
    outDir: "../../extensions/theme-app/assets",
    emptyOutDir: true,
    lib: {
      entry: "src/index.ts",
      formats: ["iife"],
      name: "typesenseShopifyBundle",
      fileName: () => "typesense-shopify.js",
      cssFileName: "typesense-shopify",
    },
  },
});
