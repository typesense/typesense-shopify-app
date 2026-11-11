{
  description = "Typesense Search for Shopify development shell";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixpkgs-unstable";

  outputs =
    { nixpkgs, ... }:
    let
      systems = [
        "aarch64-darwin"
        "aarch64-linux"
        "x86_64-linux"
      ];
      forEachSystem = f: nixpkgs.lib.genAttrs systems (system: f nixpkgs.legacyPackages.${system});
    in
    {
      devShells = forEachSystem (pkgs: let
        # the browser tests run firefox and webkit, the version has to match @playwright/test in package.json
        browsers = pkgs.playwright-driver.browsers.override {
          withChromium = false;
          withChromiumHeadlessShell = false;
        };
      in {
        default = pkgs.mkShell {
          # corepack runs the pnpm version package.json pins, as ci and the docker image do
          packages = [
            pkgs.nodejs_22
            pkgs.corepack_22
            pkgs.shopify-cli
          ];
          env = {
            COREPACK_ENABLE_DOWNLOAD_PROMPT = "0";
            # the cli otherwise downloads cloudflared into its own folder, which the nix store keeps read only
            SHOPIFY_CLI_CLOUDFLARED_PATH = pkgs.lib.getExe pkgs.cloudflared;
            PLAYWRIGHT_BROWSERS_PATH = "${browsers}";
            PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD = "1";
            PLAYWRIGHT_SKIP_VALIDATE_HOST_REQUIREMENTS = "1";
          };
        };
      });
    };
}
