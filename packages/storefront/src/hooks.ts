import type { StorefrontProduct } from "@typesense-shopify/storefront-config";
import type { Hit, TemplateParams } from "instantsearch.js";

// algolia's app takes a developer's hooks through window.algoliaShopify.hooks.registerHook once document sends
// algolia.hooks.initialize. a hook written for it ports to these names
export const HOOKS_INITIALIZE = "typesense.hooks.initialize";
export const HOOK_REGISTERED = "typesense.hooks.registered";

type Markup = ReturnType<TemplateParams["html"]>;

// algolia's arguments. this app sends no click events, and the last one does nothing
export type ProductTemplate = (
  defaultTemplate: Markup,
  hit: Hit<StorefrontProduct>,
  html: TemplateParams["html"],
  components: TemplateParams["components"],
  trackSearchAttribution: (hit: Hit<StorefrontProduct>) => void,
) => Markup | string;

export interface HookRegistry {
  // the latest hook registered under each name
  readonly registered: Readonly<Record<string, unknown>>;
  readonly registerHook: (name: string, hook: unknown) => void;
}

declare global {
  interface Window {
    typesenseShopify?: { readonly hooks: HookRegistry };
  }
}

// a developer's script registers the hook, with algolia's arguments
const isProductTemplate = (hook: unknown): hook is ProductTemplate => typeof hook === "function";

export const productTemplate = (): ProductTemplate | undefined => {
  const hook = window.typesenseShopify?.hooks.registered["beforeInstantSearchProductTemplate"];
  return isProductTemplate(hook) ? hook : undefined;
};

// the entry runs on every page. the results page's chunk reads the hooks whenever it draws, and draws again on each
// registration
export const installHooks = (): void => {
  const registered: Record<string, unknown> = {};
  window.typesenseShopify = {
    hooks: {
      registered,
      registerHook: (name, hook) => {
        registered[name] = hook;
        document.dispatchEvent(new Event(HOOK_REGISTERED));
      },
    },
  };
  document.dispatchEvent(new Event(HOOKS_INITIALIZE));
};
