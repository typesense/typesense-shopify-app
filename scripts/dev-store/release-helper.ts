import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Result } from "better-result";
import { connectHelper, HELPER_SCOPES, helperInstallation, run } from "./helper";

// the cli rewrites a config it links, so it gets a copy outside the tracked files
const DIRECTORY = join(".cache", "helper-app");

const config = (clientId: string) => `client_id = "${clientId}"
name = "Typesense test helper"
application_url = "https://shopify.dev/apps/default-app-home"
embedded = true

[access_scopes]
scopes = "${HELPER_SCOPES.join(",")}"

[auth]
redirect_urls = []

[webhooks]
api_version = "2026-07"
`;

run(async () => {
  const helper = connectHelper(process.env);
  if (helper.isErr()) {
    return helper;
  }
  mkdirSync(DIRECTORY, { recursive: true });
  writeFileSync(join(DIRECTORY, "shopify.app.toml"), config(process.env.SHOPIFY_TEST_HELPER_CLIENT_ID ?? ""));
  const deploy = spawnSync(
    "shopify",
    ["app", "deploy", "--path", DIRECTORY, "--allow-updates", "--message", "scopes for the dev store scripts"],
    { stdio: "inherit" },
  );
  if (deploy.status !== 0) {
    return Result.err({ message: `shopify app deploy exited with ${deploy.status ?? deploy.signal}` });
  }
  const installed = await helperInstallation(helper.value.admin);
  if (installed.isErr()) {
    return installed;
  }
  const lacking = HELPER_SCOPES.filter((scope) => !installed.value.scopes.includes(scope));
  if (lacking.length > 0) {
    const store = helper.value.shop.replace(".myshopify.com", "");
    console.log(
      `\nreleased. ${helper.value.shop} has not granted ${lacking.join(", ")} yet: open https://admin.shopify.com/store/${store}/apps/${installed.value.handle} and accept the update`,
    );
  } else {
    console.log(`\nreleased, and ${helper.value.shop} has granted every scope`);
  }
  return Result.ok(undefined);
});
