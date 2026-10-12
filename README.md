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

## Deployment

The Dockerfile builds one image that runs one process: the admin, the webhooks and the scheduler. Run a single replica. Mount the config file and set `CONFIG_PATH`. Bulk exports are staged in `TMPDIR`, which must be writable. Set `application_url` and the auth redirect URLs in your app config to the deployed URL before `pnpm deploy`.

## License

[ISC](LICENSE)
