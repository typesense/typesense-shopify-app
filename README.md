# Typesense Search for Shopify

Syncs one Shopify store's catalog into a Typesense cluster you run (self-hosted or Typesense Cloud) and adds Typesense-powered search to the storefront. You deploy it yourself for your store. It needs no database: Typesense, app-owned metafields and a config file hold all its state.

> Early development. The first release covers products and collections sync, a status page in the Shopify admin, and storefront autocomplete and a results page.

## Requirements

- Node 22.12 or newer, pnpm
- A Shopify app created in the [Dev Dashboard](https://dev.shopify.com/) under the organization that owns the store, with custom distribution
- A Typesense cluster (version 30 or newer) and an admin API key for it
- Docker, for the integration tests

## Setup

```sh
pnpm install
pnpm config:link                                         # create a config for your own Shopify app
cp .env.example .env                                     # SHOPIFY_API_KEY, SHOPIFY_API_SECRET, TYPESENSE_ADMIN_API_KEY
cp typesense-shopify.example.json typesense-shopify.json  # shop domain, cluster nodes, indexing settings
pnpm dev
```

The config file is read from `CONFIG_PATH` (default `./typesense-shopify.json`). Secrets come from the environment only.

For a local Typesense:

```sh
docker run -p 8108:8108 --tmpfs /data typesense/typesense:30.2 --data-dir /data --api-key=xyz --enable-cors
```

and point the config file at `{ "host": "localhost", "port": 8108, "protocol": "http" }` with `TYPESENSE_ADMIN_API_KEY=xyz`.

## Scripts

| Script                  | What it does                           |
| ----------------------- | -------------------------------------- |
| `pnpm dev`              | Shopify CLI dev server behind a tunnel |
| `pnpm build`            | production build                       |
| `pnpm start`            | serve the build                        |
| `pnpm typecheck`        | route type generation and `tsc`        |
| `pnpm lint`             | oxlint, with type-aware rules          |
| `pnpm format`           | oxfmt                                  |
| `pnpm test`             | unit tests                             |
| `pnpm test:integration` | tests against a Typesense container    |
| `pnpm test:e2e`         | sync tests against a dev store         |
| `pnpm store:populate`   | fill a dev store with test products    |
| `pnpm store:clean`      | delete what `store:populate` created   |

## Dev store

`pnpm store:populate` tops a dev store up to 5,200 variants (about 20 per product, some drafts, some hidden from the Online Store, a few with metafields) and adds 10 smart and 10 manual collections. Running it again only adds what is missing. `pnpm store:clean` deletes exactly what it created: products tagged `ts-populate` and collections whose handle starts with `ts-populate-`.

The app only reads the store, so the scripts and the end-to-end tests write through a separate test helper app:

1. In the Dev Dashboard, under the organization that owns the store, create an app (for example "Typesense test helper").
2. Give its version the scopes `read_products,write_products,read_publications,write_publications` and release it. The publications scopes publish what the scripts create to the Online Store.
3. Install it on the dev store.
4. Copy its client id and secret into `.env` as `SHOPIFY_TEST_HELPER_CLIENT_ID` and `SHOPIFY_TEST_HELPER_CLIENT_SECRET`. `SHOPIFY_TEST_STORE` defaults to `typesense-testing.myshopify.com`.

`pnpm test:e2e` checks the running app against the dev store: a title edit reaching every variant document, a burst of 50 updates causing one refetch, and a delete removing every variant document. It needs `pnpm dev` running against the cluster in the config file, and the test helper app. Products it creates are tagged `ts-e2e` and deleted afterwards, and leftovers of an earlier run are deleted first. It skips itself with the reason when something is missing. Timings are written to `tests/e2e/.results.json`.

## Deployment

The Dockerfile builds one image that runs one process: the admin, the webhooks and the scheduler. Run a single replica. Mount the config file and set `CONFIG_PATH`. Bulk exports are staged in `TMPDIR`, which must be writable. Set `application_url` and the auth redirect URLs in your app config to the deployed URL before `pnpm deploy`.

Shoppers' browsers search the cluster directly with a scoped search-only key. By default they get the nodes in `typesense.nodes`. When the tool reaches Typesense at an address browsers cannot, such as a private network, set `storefront.nodes` (and optionally `storefront.nearest_node`) to the public https address. Typesense allows cross-origin requests by default, and `--cors-domains` restricts them to the store's domains.

## License

[ISC](LICENSE)
