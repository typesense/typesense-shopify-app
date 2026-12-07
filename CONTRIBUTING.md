# Contributing

This file covers work on the code: local development, the scripts, the tests, the dev store and the project's conventions. [README.md](README.md) covers deploying and running the tool. Report a bug or ask a question in the repository's [GitHub issues](https://github.com/typesense/typesense-shopify-app/issues).

## Development

You need Node 22.12 or newer, pnpm through [corepack](https://nodejs.org/api/corepack.html) and the [Shopify CLI](https://shopify.dev/docs/api/shopify-cli). The nix shell provides all three, plus the browsers the browser tests run and the `cloudflared` binary the CLI's tunnel uses. It supports Apple silicon macOS, ARM Linux and x86 Linux.

```sh
nix develop
```

To run the tool against a dev store:

1. Create an app in the Dev Dashboard under the organization that owns the dev store, and write its app config, as steps 1 and 5 of the README's [Deployment](README.md#deployment) show.
2. Install the dependencies and copy the example files:

   ```sh
   pnpm install
   cp .env.example .env
   cp typesense-shopify.example.json typesense-shopify.json
   ```

3. In `.env`, set `TYPESENSE_ADMIN_API_KEY`. In `typesense-shopify.json`, set `shop` to the dev store's domain and `typesense.nodes` to your cluster.
4. To use a local Typesense instead of a cluster, start one:

   ```sh
   docker run -p 8108:8108 --tmpfs /data typesense/typesense:30.2 --data-dir /data --api-key=xyz
   ```

   Then set `typesense.nodes` to `[{ "host": "localhost", "port": 8108, "protocol": "http" }]` and `TYPESENSE_ADMIN_API_KEY=xyz`. The tool accepts http for `localhost`.

5. Run `pnpm dev`. The Shopify CLI starts the tool behind a tunnel and gives it the app's client id, client secret and URL. Open the app in the dev store's admin to see the status page.

`pnpm dev` rebuilds the storefront bundle when a file under `packages/storefront` changes. It also leaves a dev preview of the app on the store, which `shopify app dev clean` removes.

Browsers need more before the storefront can search a local Typesense:

- Safari upgrades the storefront's requests to `http://localhost` to https. Put an https proxy with a certificate Safari trusts in front of Typesense, and list it in `storefront.nodes`.
- Firefox and Chrome hold the requests until you allow the store to access apps and services on your device.

## Scripts

| Script                   | What it does                                                                                                |
| ------------------------ | ----------------------------------------------------------------------------------------------------------- |
| `pnpm dev`               | runs `shopify app dev`, the tool behind a tunnel with a dev preview on the store                            |
| `pnpm dev:storefront`    | rebuilds the storefront bundle on every change. `pnpm dev` runs it                                          |
| `pnpm build`             | builds the server                                                                                           |
| `pnpm build:storefront`  | builds the storefront bundle into `extensions/theme-app/assets` and checks its size                         |
| `pnpm start`             | serves the server build                                                                                     |
| `pnpm deploy`            | runs `build:storefront`, then `shopify app deploy`                                                          |
| `pnpm config:use <name>` | makes `shopify.app.<name>.toml` the Shopify CLI's default config                                            |
| `pnpm shopify <command>` | runs a Shopify CLI command, such as `pnpm shopify app env show`                                             |
| `pnpm typecheck`         | generates the route types and runs `tsc`                                                                    |
| `pnpm lint`              | runs oxlint with type-aware rules, and fails on warnings                                                    |
| `pnpm format`            | formats the code with oxfmt                                                                                 |
| `pnpm format:check`      | fails when a file is not formatted                                                                          |
| `pnpm docs:config`       | writes `docs/configuration.md` from the config schema. With `--check` it fails when the file is out of date |
| `pnpm test`              | runs the unit and storefront tests                                                                          |
| `pnpm test:integration`  | runs the tests against a Typesense container                                                                |
| `pnpm test:e2e`          | runs the sync tests against a dev store                                                                     |
| `pnpm test:browser`      | runs the storefront tests on a dev store's themes                                                           |
| `pnpm store:helper`      | releases the test helper app's scopes                                                                       |
| `pnpm store:populate`    | fills a dev store with test data                                                                            |
| `pnpm store:clean`       | deletes what `store:populate` created                                                                       |
| `pnpm store:themes`      | sets up the dev store's test themes                                                                         |

The storefront's four asset files are built, not committed. Release the app with `pnpm deploy`, which builds them first, and never with `shopify app deploy` alone.

## Tests

| Suite       | Command                 | Runs                                                                                                    | Needs                                                                |
| ----------- | ----------------------- | ------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| unit        | `pnpm test`             | `tests/unit` in Node, the locale file checks included                                                   | nothing                                                              |
| storefront  | `pnpm test`             | `tests/storefront` in jsdom: the autocomplete, prices, the results page, routing and filters            | nothing                                                              |
| integration | `pnpm test:integration` | `tests/integration` against a Typesense container, `TYPESENSE_TEST_IMAGE` or `typesense/typesense:30.2` | Docker                                                               |
| e2e         | `pnpm test:e2e`         | `tests/e2e` against the running tool and a dev store                                                    | the [dev store](#dev-store) setup, `pnpm dev` running                |
| browser     | `pnpm test:browser`     | `tests/browser`, Playwright in Chromium, Firefox and WebKit, one worker                                 | the [dev store](#dev-store) setup, `pnpm dev` running, the nix shell |

The integration tests start their own container, so they never touch a Typesense you run on port 8108.

The e2e and browser suites skip themselves with the reason when something they need is missing. Both need `pnpm dev` running against the cluster in the config file, a config file whose `shop` is the helper app's store, and the [test helper app](#dev-store). Restart `pnpm dev` before either suite after any edit under `extensions/` or `packages/storefront`. Shopify stops sending the dev app webhooks once `shopify app dev` updates its preview.

### e2e

`pnpm test:e2e` checks that:

- a title edit reaches every variant document, and a burst of 50 updates causes one refetch
- a product with 120 variants is indexed and edited whole
- a variant's stock going to zero and back updates its document
- a product is hidden from search when its `seo.hidden` metafield is set to 1, and searchable again when it is removed
- a product metafield set through the API reaches the index
- products are rebuilt with the field of a new metafield definition, and again without it once the definition is deleted
- the products of the "Best sellers" collection from `store:populate` rank in Shopify's order after a start
- a delete removes every variant document

With blog posts and pages turned on in the config file, it also checks the scheduled runs:

- A scheduled run adds a new page and post, applies an edit, and removes an unpublished page and a deleted one. It also removes a page and a post from `store:populate` after the test sets their `seo.hidden` to 1.
- The scheduled products run picks up a variant metafield set through the API and a renamed metaobject.
- That test sets `shopify.reconcile.content_interval_minutes` in the config file to 1, checks that two content runs start a minute apart, and puts the file back. It takes about four minutes. Stopping the suite during it leaves the interval at 1 in the file.
- Another test adds a tag to the config file's ignore tags and checks that products and posts rebuild without the tagged ones. It then puts the file back and checks that the next rebuild restores them.

Products the suite creates are tagged `ts-e2e`, and the blogs, posts and pages it creates have handles starting with `ts-e2e-`. It deletes all of them afterwards, and deletes leftovers of an earlier run first. Timings go to `tests/e2e/.results.json`.

### Browser

`pnpm test:browser` needs `SHOPIFY_STOREFRONT_PASSWORD` in `.env`, and runs inside `nix develop`, which provides the browsers. On each theme it checks that the header search suggests products from Typesense as the shopper types, that the arrow keys and Enter open the marked suggestion, and that the theme's own suggestions never search. On Dawn it also suggests a page and a blog post by their titles.

On each theme with the Search results block:

- The search page shows Typesense's results in place of the theme's, and the URL stays as it is while the shopper scrolls. Without Typesense it shows the theme's own.
- The "Best sellers" and "Most relevant" collections list Typesense's results in the theme's order and keep what the theme shows above its products. Without Typesense they show the theme's own.

On Dawn:

- The "Sorts" collection matches Shopify's order in its manual, title, price and date sorts, as does the first page of `/collections/all`. A collection filtered by a tag in its path keeps the theme's results.
- `/collections/all` lists Dawn's own filters in the same order, Care's values in the same order, and each swatch in Dawn's color.
- The search page shows Featured, as Dawn's does, and lists the sold-out hat after the one in stock, as the header search does.
- A category color filter finds the products Shopify's own filter shows, variant by variant.
- The app's own filters name the T-shirts' category and show each fabric in Dawn's color.
- On `/fr` the Color filter lists Teal under its English name and ignores Sarcelle in the URL.
- In Arabic, which stays left to right on Dawn, the filters open from the left.
- In the "Germany (test)" market, the search page and header search show the Storefront API's euro prices, a fixed price among them, and no price filter.

On Horizon in Arabic, the search page and the header search follow the page's right to left direction. The English count, product titles, See all and price ranges read left to right, and the header search marks its English headings as English.

## Dev store

The e2e and browser tests run against a dev store that the following scripts fill and a helper app writes to.

### The test helper app

The tool only reads the store, so the scripts and the tests write through a separate helper app:

1. In the Dev Dashboard, under the organization that owns the store, create an app, such as "Typesense test helper".
2. Copy its client id and secret into `.env` as `SHOPIFY_TEST_HELPER_CLIENT_ID` and `SHOPIFY_TEST_HELPER_CLIENT_SECRET`. Set `SHOPIFY_TEST_STORE` to the store's domain. It defaults to `typesense-testing.myshopify.com`.
3. Run `pnpm store:helper`. It releases a version of the helper with the scopes in `scripts/dev-store/helper.ts` through the Shopify CLI, which an app needs before it can be installed. Its scope check then fails, because the app is not installed yet.
4. In the Dev Dashboard, open the helper, select **Install app** on its **Installs** card, choose the dev store and select **Install**.
5. Run `pnpm store:helper` again. It prints any scope the store has not granted yet and the admin page where you accept it.
6. In the Partner Dashboard, on the helper's **Protected customer data access** page, select **Protected customer data** in step 1. The orders need it, and a dev store needs no review.

### Test data

`pnpm store:populate` tops a dev store up to 5,200 variants, about 20 per product. Some products are drafts, some are hidden from the Online Store and a few carry metafields. It also adds:

- 10 smart and 10 manual collections, and a "Best sellers" and a "Most relevant" collection over eight products, seven of which eight paid orders buy in different amounts
- a "Sorts" collection, sorted manually, of six products that join it in another order than they were created in. One of them gains a variant last, three share a price and three share a title
- definitions for four `ts_populate` product metafields and one variant metafield, so Search & Discovery can filter on them, with `ts_populate.fabric` referencing entries of a `ts_populate_fabric` metaobject type that have swatches
- four color entries with swatches and a T-shirt whose Color option links to them through its category metafield, a second T-shirt like it with two variants, one of them sold out, and a third with its colors set on the product and no linked option
- a hat that cannot be sold and one in stock, both found by a search for "quillon", the sold-out one by its title
- a "Germany (test)" market in euros with rounding on, where one variant of each of the eight ranked products has a fixed price
- French and Arabic, published at `/fr` and `/ar`, and a T-shirt whose Color option and its Teal value have French names
- a blog with 10 posts, a draft and a scheduled one among them, and 6 pages, one of them unpublished

Running it again adds only what is missing. A dev store takes five new orders a minute, so the orders take about two minutes. The helper sees only the last 60 days of orders, so after that a run adds the eight orders again, in the same proportions.

`pnpm store:clean` deletes what `store:populate` created: orders and products tagged `ts-populate`, the `ts_populate` metafield definitions and the `ts_populate_fabric` type. It also deletes color and fabric entries, markets, collections, blogs, posts and pages whose handle starts with `ts-populate-`. It leaves the languages on and orders older than 60 days in place. Deleting a blog also deletes any post you added to it.

Search & Discovery has no API for its filters, so add these in the Search & Discovery app by hand:

- a Color filter on the product option, with Forest and Olive grouped as Green
- a Care filter on the product metafield, with its values sorted manually and "Wool, wash cold" first
- a Color filter on the category metafield
- a Weight in grams filter on the product metafield
- a Category filter, a Featured filter and a Fabric filter

### Test themes

- `pnpm store:themes` uploads unpublished copies of Dawn and Horizon from Shopify's repositories at pinned commits, and duplicates the store's Debut. It names each copy `ts-test <theme> <version>`, and turns the app's embed on and every other app's embed off. On Dawn and Horizon it adds the Search results block to the search and collection templates, plus a copy of the collection template whose block shows the app's own filters, opened with `?view=ts-own-filters`.
- `pnpm store:themes` runs the Shopify CLI, signed in to the store. An embed's id differs per app and has no API, so the first run stops with a theme editor link that turns the embed on. Save there and run it again.
- Prestige and Impulse are Theme Store trials, which the API and the CLI cannot copy. Start a trial of each. In the theme editor, turn the app's embed on and other search apps' embeds off. Add the Search results block to the search template and, in a section right after the product grid, to the collection template, and save. Then list them in `.env` as `SHOPIFY_TEST_TRIAL_THEMES=Prestige=<theme id>,Impulse=<theme id>`.

## CI

GitHub Actions runs two jobs on every push to `master` and on every pull request:

- **Typecheck, lint, format, unit, storefront bundle** runs `pnpm typecheck`, `pnpm lint`, `pnpm format:check`, `pnpm test`, `pnpm build:storefront` and `pnpm docs:config --check`.
- **Integration** runs `pnpm test:integration` against `typesense/typesense:30.2`.

The e2e and browser suites need a dev store, so they run only on your machine.

## Code conventions

- Plain TypeScript, ESM, strict.
- Expected failures are [`better-result`](https://github.com/dmmulroy/better-result) values, composed with method chains such as `.andThen` and `.map`, with no generators. Throw only for bugs and broken invariants.
- Validate every boundary with zod v4 through `server/lib/decode.ts`, which turns a parse failure into a tagged error.
- Services are factory functions that take their dependencies as arguments and return plain objects. `server/app.ts` is the only place that wires them.
- Long operations take an `AbortSignal`, and cleanup goes in `finally`.
- The admin follows the versions of Shopify's React Router app template, not the latest releases.
- Comments are rare and lowercase, and say only what the code cannot.
- Commits follow Conventional Commits, with a subject line only.

## Storefront size budgets

`packages/storefront` builds the two scripts the theme app extension loads. `pnpm build:storefront` fails when either is over its limit, measured with gzip at level 9:

| File                                 | Loads on                                                       | Limit                  |
| ------------------------------------ | -------------------------------------------------------------- | ---------------------- |
| `typesense-shopify.js`               | every storefront page, from the app embed                      | 10 KB (10,240 bytes)   |
| `typesense-shopify.instantsearch.js` | the search and collection pages, from the Search results block | 140 KB (143,360 bytes) |

The first file imports no library. Its expected failures are a plain `{ ok: true, ... } | { ok: false, error }` union, and it trusts the published config once its `version` matches. InstantSearch and its Typesense adapter live only in the second file. Measure a package's gzip cost before you add one to `packages/storefront`.

## Adding a language

The storefront's text lives in `extensions/theme-app/locales/`. [Add a language](README.md#add-a-language) in the README gives the steps and the rules `pnpm test` checks.
