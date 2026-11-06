import { defineConfig } from "vite";

// the theme app extension serves its assets under fixed names. an iife build takes one entry, and the results page's
// chunk is a build of its own in the instantsearch mode
const BUNDLES = {
  entry: { entry: "src/index.ts", name: "typesense-shopify" },
  instantsearch: { entry: "src/instantsearch/index.ts", name: "typesense-shopify.instantsearch" },
};

export default defineConfig(({ mode }) => {
  const bundle = mode === "instantsearch" ? BUNDLES.instantsearch : BUNDLES.entry;
  return {
    root: import.meta.dirname,
    build: {
      outDir: "../../extensions/theme-app/assets",
      // the builds share the folder, scripts/storefront-build.ts empties it before a build that doesn't watch
      emptyOutDir: false,
      lib: {
        entry: bundle.entry,
        formats: ["iife"],
        name: "typesenseShopifyBundle",
        fileName: () => `${bundle.name}.js`,
        cssFileName: bundle.name,
      },
    },
  };
});
