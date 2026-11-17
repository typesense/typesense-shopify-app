import { readFileSync } from "node:fs";
import type { Page } from "@playwright/test";
import { z } from "zod";
import { decodeJson } from "../../../server/lib/decode";

export const SETUP_PATH = ".cache/browser/setup.json";

const TestTheme = z.object({
  name: z.string(),
  id: z.number(),
  // false for a vintage theme, which has no results page block
  results: z.boolean(),
});
export type TestTheme = z.infer<typeof TestTheme>;

const Setup = z.object({
  // why the tests cannot run, null when they can
  skip: z.string().nullable(),
  themes: z.array(TestTheme),
  // host:port of the storefront's typesense nodes, and of those among them on plain http
  nodes: z.array(z.string()),
  localNodes: z.array(z.string()),
  // the index the app writes, which a test reads with the admin key from .env
  products: z.object({ alias: z.string(), url: z.string() }).nullable(),
  // whether the config file indexes pages and blog posts
  content: z.boolean(),
});
export type Setup = z.infer<typeof Setup>;

// written by the global setup before any test file loads
export const readSetup = (): Setup => {
  const setup = decodeJson(Setup, readFileSync(SETUP_PATH, "utf8"), SETUP_PATH);
  if (setup.isErr()) {
    throw setup.error;
  }
  return setup.value;
};

// webkit upgrades the storefront's http requests to a local typesense to https, so they go to it over http from here
export const reachLocalTypesense = async (page: Page, localNodes: ReadonlyArray<string>): Promise<void> => {
  for (const node of localNodes) {
    await page.route(`https://${node}/**`, async (route) => {
      const response = await route.fetch({
        url: route
          .request()
          .url()
          .replace(/^https:/, "http:"),
      });
      await route.fulfill({ response });
    });
  }
};

// a search sent to the storefront's own typesense, not to another search app's
export const isSearch = (url: string, nodes: ReadonlyArray<string>): boolean => {
  const parsed = new URL(url);
  const port = parsed.port || (parsed.protocol === "https:" ? "443" : "80");
  return parsed.pathname.endsWith("/multi_search") && nodes.includes(`${parsed.hostname}:${port}`);
};

// a page of the store as the theme renders it, without publishing the theme
export const previewUrl = (path: string, theme: TestTheme): string => {
  const url = new URL(path, "https://store.invalid");
  url.searchParams.set("preview_theme_id", String(theme.id));
  return `${url.pathname}${url.search}`;
};
