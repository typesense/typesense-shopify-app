# Typesense Search for Shopify

Syncs one Shopify store's catalog into a Typesense cluster you run (self-hosted or Typesense Cloud) and adds Typesense-powered search to the storefront. You deploy it yourself for your store. It needs no database: Typesense, app-owned metafields and a config file hold all its state.

> Early development. It syncs products, collections, blog posts and pages, and has a status page in the Shopify admin and a storefront autocomplete and results pages for search and collections.

## What it does

- **Sync.** A full reindex reads the catalog through a bulk export into a new collection and swaps an alias to it, so search never sees a half-built index. Webhooks keep it current within seconds, and scheduled reconciles repair anything a lost webhook missed. Some changes send no webhook: blog posts and pages, a variant metafield set through the API, and an edit to a metaobject that products reference. These are read again every 15 minutes, or at the interval set in `shopify.reconcile.content_interval_minutes`. Each product also carries its place in the store's best-selling order. Sales move that order and no webhook reports it, so the tool reads it from the Storefront API on every products rebuild, at start and every night at 03:00 UTC. A product, variant, collection, blog post or page whose title contains `[hidden]` stays out of the index, as do the posts of a blog whose title contains it.
- **Metafields.** Each product and variant metafield definition that Search & Discovery can filter on becomes a typed field, named after its filter parameter (`p.m.custom.material` for `filter.p.m.custom.material`). A metaobject reference stores the metaobject's name and swatch with its id, and a category metafield such as Color stores the taxonomy values Search & Discovery groups it by, per variant. Adding, removing or retyping a definition rebuilds products. Renaming one does not.
- **Status page.** In the Shopify admin: cluster health, document counts, builds, reconciles, the last webhooks, and a product lookup that says why a product is or is not searchable.
- **Storefront.** A theme app embed adds autocomplete to the theme's own search inputs. It suggests products, and collections, pages and blog posts when the config file indexes them. A "Search results" app block replaces the products of the theme's search and collection pages with filters, sorting and pagination. The filters are the store's Search & Discovery filters, in their order and under their labels. Shoppers' browsers search the cluster directly with a scoped, search-only key.

## Differences from Shopify's search

A store that sells in one market on an Online Store 2.0 theme keeps what Shopify's search and Search & Discovery give it, apart from the differences below.

Search:

- Search matches the words a shopper types. Shopify's semantic search, which also finds related words and concepts, has no counterpart here.
- Shopify's search syntax for a single field, such as `title:shirt`, and its `OR` operator don't work here.
- Gift card products are not indexed, so they don't show in the autocomplete, the search results or a collection page that uses the Search results block.
- Product boosts set in Search & Discovery have no effect.
- The autocomplete does not suggest search terms, which Shopify's predictive search does by default.
- The search results list products only. Shopify's can add up to two pages or blog posts to the first page.
- The search page ignores `options[unavailable_products]` in its URL, which Shopify's obeys over its own setting. The app embed's **Sold-out products** setting decides.
- Don't expect Shopify's search analytics to count clicks and purchases from these results.

Languages and markets:

- Products are indexed in the store's primary language, so a translated storefront searches and shows them in that language.
- The app's own text is English until someone adds the language, as [Languages](#languages) describes.
- A product a market does not sell can still show there, and whether a product counts as sold out follows its stock across the whole store.
- [Currencies](#currencies) lists the differences in prices.

Filters:

- A Search & Discovery value group shows as its separate values, because Liquid does not list a group's members.
- With the filters from Search & Discovery, the search page shows a true or false filter only if Shopify's results for the query the page opened with have it. On a store past 5,000 products the same goes for every filter, and a page that opens with no query shows none. A later search does not add a filter until the page loads again.
- Values that only Typesense returns, such as those of a later search, are added in Typesense's order. A label or swatch chosen in Search & Discovery applies only to the values Liquid lists, and a category metafield value outside them gets an empty dashed swatch, not its taxonomy color.

Collection pages:

- "Featured" is offered only on a collection sorted manually in the admin.
- Among products with equal sales, Shopify appears to list the most recently added to the collection first. The app lists the most recently created first.
- In the other sorts on a collection not sorted manually, ties follow the order products were created in. Shopify appears to follow the order they joined the collection.
- A product new to the index sorts after the ranked ones until the next best-selling refresh.
- Products past the 25,000th best seller have no rank and sort last, because the Storefront API stops paginating there.

### Known limit

Shopify limits a query to 1,000 points, and each variant metafield definition Search & Discovery can filter on adds about 10 to the query that reads a product again. Past about 80 of those definitions that query always fails, so webhooks and reconciles stop updating products and only a full reindex does.

## Requirements

- Node 22.12 or newer, and pnpm through [corepack](https://nodejs.org/api/corepack.html) (`corepack enable`)
- The [Shopify CLI](https://shopify.dev/docs/api/shopify-cli), installed globally
- A Shopify app created in the [Dev Dashboard](https://dev.shopify.com/) under the organization that owns the store, with custom distribution
- A Typesense cluster, version 30 or newer, and an admin API key for it (see [The Typesense key](#the-typesense-key))
- Docker, for the container and the integration tests

## Configuration

The tool reads one JSON file, at `CONFIG_PATH` (default `./typesense-shopify.json`), and its secrets from the environment: `SHOPIFY_API_KEY`, `SHOPIFY_API_SECRET`, `SHOPIFY_APP_URL` and `TYPESENSE_ADMIN_API_KEY`. The first two are the app's client id and secret, under its Settings in the Dev Dashboard; `pnpm dev` supplies them in development. [`typesense-shopify.example.json`](typesense-shopify.example.json) is a starting point and [`docs/configuration.md`](docs/configuration.md) describes every key. The tool checks both when it starts and stops with the problems named.

## The Typesense key

Give the tool an admin key limited to the actions it calls, with its collection actions limited to the collections of its namespace. The namespace defaults to `s` and the shop's numeric id; set `namespace` in the config file to know it in advance. With the cluster's bootstrap key:

```sh
curl "https://<cluster host>/keys" -X POST \
  -H "X-TYPESENSE-API-KEY: <bootstrap key>" -H "Content-Type: application/json" \
  -d '{
    "description": "typesense-shopify",
    "actions": ["collections:*", "documents:*", "aliases:*", "keys:create", "keys:delete", "keys:list", "keys:get", "debug:list"],
    "collections": ["^<namespace>_.*"]
  }'
```

The tool mints the storefront's search-only key from it. Typesense applies the collection pattern to collection actions only, so on a cluster shared with other apps this key can also list and delete their keys. The status page names anything the key lacks.

## The app config

`shopify.app.toml` is a template with the scopes and webhooks the tool needs and no `client_id`. Copy it to a config of your own, which git ignores, and make it the Shopify CLI's default:

```sh
cp shopify.app.toml shopify.app.<name>.toml  # set client_id to the app's client id, and name
pnpm config:use <name>
```

Don't create it with `shopify app config link`: that pulls the app's config from the Dev Dashboard, which for a new app has no webhooks, and writes it over the file. Changing `name` renames the app but not its handle, the slug in its admin URL, which keeps the name the app was created with.

When you update the tool, bring the template's scopes and webhooks over to your config before `pnpm deploy`. New scopes, such as `read_content` for blog posts and pages, `unauthenticated_read_product_listings` for the best-selling order, or `read_metaobjects` and `read_metaobject_definitions` for metaobject references, then wait for approval in the store's admin, which asks the next time the app is opened.

## Development

With [the app config](#the-app-config) in place:

```sh
pnpm install
cp .env.example .env                                     # SHOPIFY_API_KEY, SHOPIFY_API_SECRET, TYPESENSE_ADMIN_API_KEY
cp typesense-shopify.example.json typesense-shopify.json  # shop domain, cluster nodes, indexing settings
pnpm dev
```

`pnpm dev` runs the Shopify CLI dev server behind a tunnel, which sets `SHOPIFY_APP_URL`. For a local Typesense:

```sh
docker run -p 8108:8108 --tmpfs /data typesense/typesense:30.2 --data-dir /data --api-key=xyz --enable-cors
```

and point the config file at `{ "host": "localhost", "port": 8108, "protocol": "http" }` with `TYPESENSE_ADMIN_API_KEY=xyz`.

Safari, Firefox and Chrome need more before the storefront can search a local Typesense. Safari upgrades the storefront's requests to `http://localhost` to https, so put an https proxy with a certificate Safari trusts in front of Typesense and list it in `storefront.nodes`. Firefox and Chrome hold the requests until you allow the store to access apps and services on your device.

## Deployment

In this order:

1. **Release the app.** In [your app config](#the-app-config), set `application_url` to the URL the tool will be served at, over https, and `redirect_urls` to that URL followed by `/auth/callback`. Then run `pnpm deploy`. It builds the storefront bundle and runs `shopify app deploy`, which releases a version of the app with its scopes, webhooks and theme app extension. If you ran `pnpm dev` against the store, the dev preview it left there overrides the release, webhook URLs and theme app extension included: remove it with `shopify app dev clean --store your-store.myshopify.com`. Theme settings made under the dev preview do not carry over to the release.
2. **Start the container**, below. Until the app is installed its startup steps fail, since Shopify gives the tool no token yet, and it logs them.
3. **Install the app** on the store. The install goes through the running container, and Shopify then opens the app, whose first page load runs the startup steps again: the storefront's search key is minted if there is none, the storefront config is sent to Shopify, and any index that is missing is built. The steps run on every start and again on the first admin page load after it. A step that fails is logged and runs again then, except the clean-up of builds cut short, which runs once per start. The status page, under the app in the Shopify admin, shows the builds.
4. **Set up the theme**, below.

### The container

The Dockerfile builds one image that runs one process: the admin, the webhooks and the scheduler.

```sh
docker build -t typesense-shopify .
docker run -d --name typesense-shopify -p 3000:3000 \
  -e SHOPIFY_API_KEY="<client id>" -e SHOPIFY_API_SECRET="<client secret>" \
  -e SHOPIFY_APP_URL="https://<the tool's url>" -e TYPESENSE_ADMIN_API_KEY="<admin key>" \
  -e CONFIG_PATH=/config/typesense-shopify.json \
  -v "$PWD/typesense-shopify.json:/config/typesense-shopify.json:ro" \
  typesense-shopify
```

- Run a single replica, behind a proxy that serves the app's URL over https. It listens on `PORT`, 3000 by default.
- The process runs as user `node` (uid 1000), so the mounted config file must be readable by it.
- Bulk exports are staged in `/tmp`, which must be writable and hold an export of the catalog.
- `/healthz` answers while the process serves, and the image's health check calls it.
- On `docker stop` the tool aborts its running work and exits within seconds. A build cut short is cleaned up at the next start.

### The theme

In the theme editor:

1. Under **App embeds**, turn on **Search**. Its **Search inputs** setting selects the theme's inputs that get the autocomplete; the default matches the search forms of Dawn and Horizon. Its four **Colors**, main, secondary, muted and highlight as in Algolia's app, override the theme's colors in the autocomplete and the search results. One left empty derives from the text color, which is the theme's unless secondary is set. Its **Sold-out products** setting decides where the autocomplete and the search results put a product none of whose indexed variants can be sold. A product counts as sold out when only variants whose title contains `[hidden]` can be sold, though its product page still sells them. Show last, the default as in Shopify's search, lists it after the others in relevance order and leaves it in place in the search page's other sorts, as Shopify's search did when sorted by price, low to high. Hide leaves it out under every sort, and Show in place leaves it where it ranks. Collection pages show sold-out products in place whatever the setting, as Shopify's do. Pick what Search & Discovery's out-of-stock setting says. The app cannot read it.
2. On the **Search** template, add the **Search results** app block. It hides the theme's other sections.
3. On each collection template, add the **Search results** app block in a section right after the one that lists the products. It hides only that section, keeps the collection's own order and offers the theme's sort options. A theme that draws the collection's description in that section, as Impulse does, gets it shown above the results. Only a collection sorted manually in the admin offers "Featured", as the index holds the order of those collections only. The vendor and product type pages under `/collections`, and a collection filtered by a tag in its path such as `/collections/shoes/red`, keep the theme's results.

The autocomplete suggests up to three collections, six products, two pages and two blog posts. It matches pages and blog posts by their titles, as Shopify's predictive search does.

Vintage themes such as Debut have no JSON templates, so they get the autocomplete but not the Search results block, which needs an Online Store 2.0 theme. On Debut the autocomplete keeps Debut's own product suggestions from opening, whatever its **Enable product suggestions** setting says, so the setting can stay on. With it on, the clear button in the search page's field no longer follows the shopper's typing.

The block lists the filters set up in Search & Discovery with their labels and value order, and combines a filter's values with AND where Search & Discovery does. A filter Search & Discovery draws as swatches shows each value Shopify lists with its swatch. Its **Filters** setting can switch to the app's own filters instead: vendor, product type, tags, price, each option, availability, category and every metafield Search & Discovery can filter on. A collection of more than 5,000 products gets those too, as Shopify then gives the block none. Its **Empty filter values** setting places a value no product has once the shopper filters, as Search & Discovery's Empty values setting does, which the block cannot read: give both the same choice. It applies on collection pages, as the search page lists only the values of the shopper's query.

The block's **Theme results to hide** setting takes a CSS selector when its default does not fit the theme. The theme's results come back if the page cannot reach Typesense. Once Typesense answers, the block takes them out of the page, which stops theme scripts that keep loading more of them.

Shoppers' browsers search the nodes in `typesense.nodes` unless the config file sets `storefront`, for a tool that reaches Typesense at an address browsers cannot, such as a private network. Typesense allows cross-origin requests by default, and its `--cors-domains` flag restricts them to the store's domains.

### Currencies

In a market whose currency is not the store's, the autocomplete and the search results show each product at the price its product page shows there, fixed prices and rounding included. The shopper's browser asks Shopify's Storefront API for those prices on the store's own domain, without a token. On a store with a password, that works once the visitor has entered the password. Each price shows a moment after the results, and stays empty if the request fails. A product's price range there spans all its variants, `[hidden]` ones included, as the theme's product cards do. Shopify's search shows no price filter in such a market, and neither do the search results. The price sorts follow the store's own prices, and where a market sets fixed prices, a sort by price can put a product out of order against the price it shows. A market that keeps the store's currency but sets its own prices, through an adjustment or fixed prices, shows the store's prices.

### Languages

The storefront text comes in English, and a store language with no file of its own in `extensions/theme-app/locales/` shows it. To add a language, copy `en.default.json` to a file named after Shopify's code for the language, `fr.json` for French or `pt-BR.json` for Portuguese (Brazil). Set `language` in it to that code, translate each text and release the app with `pnpm deploy`. To change the wording in a language, edit its file and release again.

- Keep `{{ terms }}`, the words the shopper typed, and `{{ number }}`, a count. A plural form that covers one number, such as Polish `one` or Arabic `two`, may leave `{{ number }}` out.
- `count` and `show_results` have one key per plural form, from `count_zero` to `count_other`. Each language uses some of the forms. French uses `one`, `many` and `other`, and Polish uses `one`, `few`, `many` and `other`, as the [CLDR plural rules](https://www.unicode.org/cldr/charts/latest/supplemental/language_plural_rules.html) list them. Translate those. Delete the others, or translate them too for browsers with older plural rules, which may pick one. The English file keeps all six, because Shopify's theme check wants a key for each one the blocks print.
- `pnpm test` names any key a file lacks or should not have, an empty text, any placeholder it drops or adds, a `language` other than the file's code, and a file named after a code Shopify never serves or one Node's `Intl` has no plural rules for.

The app marks the text it shows with the language of the file it came from, so on a store whose language has no file, browsers and screen readers treat it as English. The shopper's search terms inside that text keep the page's language. The page's language also covers the screen reader names of the suggestions list and the filter column, and the results page's search box placeholder, which sit on elements that hold the store's or the shopper's words too. InstantSearch's own screen reader labels on the results page, such as its pagination's "Previous Page", stay English in every language. On a right to left store, the autocomplete and the results block follow the direction the theme sets on the page, as Horizon does, and English text such as product titles keeps its word order. The price slider runs left to right on every page.

## Upgrading

Run the new version of the tool before you release the new storefront. A new storefront can filter and sort on fields that only a rebuilt index has, and `pnpm deploy` releases it together with the app's scopes and webhooks.

1. Build the new image and replace the container. When it starts, the tool compares each index with what this version needs and rebuilds the ones that differ. Search stays on the old index until the new one is ready. On the status page, a rebuilt index shows a running build and then **done** with a new time. Wait for that. Some failures are retried for a few minutes. If Products or Collections stays **failed**, fix it before going on, because a new storefront can fail against the old index. Blog posts and pages need `read_content`, so on an upgrade that adds it, their builds can stay **failed** until step 4.
2. Bring the template's scopes and webhooks over to [your app config](#the-app-config) and run `pnpm deploy`.
3. If the release adds scopes, open the app in the store's admin and approve them.
4. After approving new scopes, restart the container and choose **Reindex all** on the status page. The builds in step 1 ran without those scopes and nothing rebuilds on its own when they are granted.

Upgrading from v0.1 rebuilds Products and Collections in step 1 and adds scopes, so it needs steps 3 and 4.

## Scripts

| Script                  | What it does                                           |
| ----------------------- | ------------------------------------------------------ |
| `pnpm dev`              | Shopify CLI dev server behind a tunnel                 |
| `pnpm build`            | production build                                       |
| `pnpm start`            | serve the build                                        |
| `pnpm deploy`           | build the storefront bundle and release an app version |
| `pnpm typecheck`        | route type generation and `tsc`                        |
| `pnpm lint`             | oxlint, with type-aware rules                          |
| `pnpm format`           | oxfmt                                                  |
| `pnpm test`             | unit and storefront tests                              |
| `pnpm test:integration` | tests against a Typesense container                    |
| `pnpm test:e2e`         | sync tests against a dev store                         |
| `pnpm test:browser`     | storefront tests on a dev store's themes               |
| `pnpm build:storefront` | build the storefront bundle and check its size         |
| `pnpm docs:config`      | write `docs/configuration.md` from the config schema   |
| `pnpm store:helper`     | release the test helper app's scopes                   |
| `pnpm store:populate`   | fill a dev store with test data                        |
| `pnpm store:clean`      | delete what `store:populate` created                   |
| `pnpm store:themes`     | set up the dev store's test themes                     |

## Dev store

`pnpm store:populate` tops a dev store up to 5,200 variants (about 20 per product, some drafts, some hidden from the Online Store, a few with metafields) and adds:

- 10 smart and 10 manual collections, and a "Best sellers" and a "Most relevant" collection over eight products, seven of which eight paid orders buy in different amounts,
- a "Sorts" collection, sorted manually, of six products that join it in another order than they were created in, one of which gains a variant last, with three sharing a price and three a title,
- definitions for four `ts_populate` product metafields and one variant metafield, so Search & Discovery can filter on them, with `ts_populate.fabric` referencing entries of a `ts_populate_fabric` metaobject type that have swatches,
- four color entries with swatches and a T-shirt whose Color option is linked to them through its category metafield, a second T-shirt like it with only two variants, one of them sold out, and a third with its colors set on the product and no linked option,
- a hat that cannot be sold and one in stock, both found by a search for "quillon", the sold-out one by its title,
- a "Germany (test)" market in euros with rounding on, where one variant of each of those eight products has a fixed price,
- French and Arabic, published at `/fr` and `/ar`, and a T-shirt whose Color option and its Teal value have French names,
- a blog with 10 posts (a draft and a scheduled one among them) and 6 pages (one unpublished).

Running it again only adds what is missing. A dev store takes five new orders a minute, so the orders take about two minutes. The helper sees only the last 60 days of orders, so after that a run adds the eight orders again, in the same proportions, and `pnpm store:clean` leaves the older ones. `pnpm store:clean` deletes what it created: orders and products tagged `ts-populate`, the `ts_populate` metafield definitions, the `ts_populate_fabric` type, and color and fabric entries, markets, collections, blogs, posts and pages whose handle starts with `ts-populate-`. It leaves the languages on. Deleting a blog also deletes any post you added to it.

Search & Discovery has no API for its filters, so add these in the app by hand: a Color filter on the product option, with Forest and Olive grouped as Green, a Care filter on the product metafield with its values sorted manually and "Wool, wash cold" first, a Color filter on the category metafield, a Weight in grams filter on the product metafield, a Category filter, a Featured filter and a Fabric filter.

The app only reads the store, so the scripts and the tests write through a separate test helper app:

1. In the Dev Dashboard, under the organization that owns the store, create an app (for example "Typesense test helper") and install it on the dev store.
2. Copy its client id and secret into `.env` as `SHOPIFY_TEST_HELPER_CLIENT_ID` and `SHOPIFY_TEST_HELPER_CLIENT_SECRET`. `SHOPIFY_TEST_STORE` defaults to `typesense-testing.myshopify.com`.
3. Run `pnpm store:helper`. It releases a version of the helper with the scopes in `scripts/dev-store/helper.ts` through the Shopify CLI, then prints the scopes the store has not granted yet and the admin page where you accept them.
4. In the Partner Dashboard, on the helper's "Protected customer data access" page, select "Protected customer data" in step 1. The orders need it, and a dev store needs no review.

`pnpm test:e2e` checks the running app against the dev store: a title edit reaching every variant document, a burst of 50 updates causing one refetch, a product with 120 variants indexed and edited whole, a variant's stock going to zero and back, a product marked hidden from search when its `seo.hidden` metafield is set to 1 and searchable again when it is removed, a product metafield set through the API, products rebuilt with the field of a new metafield definition and again without it once the definition is deleted, the products of the "Best sellers" collection from `store:populate` ranked in Shopify's order after a start, and a delete removing every variant document. When the config file turns blog posts and pages on, it also checks that a scheduled run adds a new page and post, applies an edit, and removes an unpublished page and a deleted one. The same run removes a page and a post from `store:populate` after the test sets their `seo.hidden` to 1, and the scheduled products run picks up a variant metafield set through the API and a renamed metaobject. That test sets `shopify.reconcile.content_interval_minutes` in the config file to 1 while it runs, reloads the app `pnpm dev` serves, checks that two content runs start a minute apart, and puts the file back afterwards. It usually takes about four minutes. Stopping the suite during it leaves the interval at 1 in the file. Another, also only with blog posts and pages on, adds a tag to the config file's ignore tags and checks that `pnpm dev` rebuilds products and posts without the tagged ones, with the `seo.hidden` values the bulk export reads. It then puts the file back and checks that the next rebuild restores them. The suite needs `pnpm dev` running against the cluster in the config file, and the test helper app. Restart `pnpm dev` before the suite after any change to the theme extension, an edit under `extensions/` or under `packages/storefront` (which `pnpm dev` rebuilds into it), because Shopify stops sending the dev app webhooks once `shopify app dev` updates its preview. Products the suite creates are tagged `ts-e2e`, blogs, posts and pages it creates have handles starting with `ts-e2e-`, and all of them are deleted afterwards. Leftovers of an earlier run are deleted first. The suite skips itself with the reason when something is missing. Timings are written to `tests/e2e/.results.json`.

`pnpm test:browser` runs Playwright in Chromium, Firefox and WebKit against the dev store's themes: on each one, the header search suggests products from Typesense as the shopper types, the arrow keys and Enter open the suggestion it marks, and the theme's own suggestions never search. On Dawn it also suggests a page and a blog post by their titles. On each one with the Search results block, the search page shows Typesense's results in place of the theme's, and the URL stays as it is while the shopper scrolls. The "Best sellers" and "Most relevant" collections list Typesense's results in the theme's order and keep what the theme shows above its products, and without Typesense they show the theme's own. On Dawn, the "Sorts" collection matches Shopify's order in its manual, title, price and date sorts, as does the first page of `/collections/all`, and a collection filtered by a tag in its path keeps the theme's results. `/collections/all` lists Dawn's own filters in the same order, Care's values in the same order and each swatch in Dawn's color. The search page shows Featured, as Dawn's does, and lists the sold-out hat after the one in stock, as the header search does. The app's own filters name the T-shirts' category and show each fabric in Dawn's color. On `/fr` the Color filter lists Teal under its English name and ignores Sarcelle in the URL. On Horizon in Arabic, the search page and the header search follow the page's right to left direction, while the English count, product titles, See all and price ranges read left to right, and the header search marks its English headings as English. On Dawn in Arabic, which stays left to right, the filters open from the left. In the "Germany (test)" market, Dawn's search page and header search show the Storefront API's euro prices, a fixed price among them, and no price filter. It needs `pnpm dev` running against the cluster in the config file, the test helper app and `SHOPIFY_STOREFRONT_PASSWORD` in `.env`. The browsers come from the nix shell, so run it inside `nix develop`. It skips itself with the reason when something is missing.

The themes it runs on:

- `pnpm store:themes` uploads unpublished copies of Dawn and Horizon from Shopify's repositories at pinned commits, and duplicates the store's Debut, each named `ts-test <theme> <version>`. On each copy it turns the app's embed on and every other app's embed off, and it adds the Search results block to the search and collection templates of Dawn and Horizon, with a copy of the collection template whose block shows the app's own filters, opened with `?view=ts-own-filters`. It runs the Shopify CLI, signed in to the store. An embed's id differs per app and has no API, so the first run stops with a theme editor link that turns the embed on: save there and run it again.
- Prestige and Impulse are Theme Store trials, which the API and the CLI cannot copy. Start a trial of each, and in the theme editor turn the app's embed on and other search apps' embeds off, add the Search results block to the search template and, in a section right after the product grid, to the collection template, and save. Then list them in `.env` as `SHOPIFY_TEST_TRIAL_THEMES=Prestige=<theme id>,Impulse=<theme id>`.

## License

[ISC](LICENSE)
