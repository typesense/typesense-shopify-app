# Typesense Search for Shopify

[![CI](https://github.com/typesense/typesense-shopify-app/actions/workflows/ci.yml/badge.svg?branch=master)](https://github.com/typesense/typesense-shopify-app/actions/workflows/ci.yml)

Typesense Search for Shopify syncs one Shopify store's catalog into a Typesense cluster you run, self-hosted or on Typesense Cloud, and replaces the storefront's search with Typesense. It is an open source tool, not an App Store app. A developer creates a Shopify app for the store, runs the tool as one container behind https and connects it to the cluster.

## What it does

- **Sync.** It indexes the store's products and collections, and its blog posts and pages when you turn them on. Webhooks and scheduled checks keep the index current. [How it works](#how-it-works) explains the sync, and [What gets indexed](#what-gets-indexed) lists what stays out.
- **Status page.** In the Shopify admin it shows the cluster's health, each index, recent builds and webhooks, and a product lookup that names each rule keeping a product out of search. See [The status page](#the-status-page).
- **Autocomplete.** An app embed suggests collections, products, pages and blog posts under the theme's own search inputs. See [Autocomplete](#autocomplete).
- **Search results.** An app block replaces the products of the theme's search and collection pages with Typesense's results, with filters, sorts and pagination. See [Search results](#search-results).

## Who it is for

- One deployment serves one store. Several stores can share a cluster, each with its own deployment and [namespace](#configuration), within the limits [The Typesense key](#the-typesense-key) describes.
- A developer creates the Shopify app, runs the container and upgrades it. A merchant cannot install the tool alone.
- The app's [scopes](#scopes) are read-only and include no order or customer scope, so the tool reads no customer data.
- The theme is an Online Store 2.0 theme, for the search and collection results. A vintage theme gets the autocomplete only.
- The cluster runs Typesense 30 or newer.
- A page that loads while Typesense is down shows the theme's own search and collection results, and the header search shows no suggestions. [When Typesense cannot be reached](#when-typesense-cannot-be-reached) gives the details.

## Differences from Shopify's search

A store that sells in one market on an Online Store 2.0 theme keeps what Shopify's search and Search & Discovery give it, apart from the differences below.

Search differs in these ways:

- Search matches the words a shopper types. It does not find related words or concepts.
- Field syntax such as `title:shirt`, and the `OR` operator, are searched as plain words.
- Product cards are the app's own: an image, the title, the product type and vendor, and the price, with a compare-at price above it struck through. They show a "Sold out" label on a product that cannot be sold, and no sale badge, no quick add and none of the theme's card settings. A developer can draw them instead, as [Replacing the card](#replacing-the-card) describes.
- Gift cards are never indexed, so they show in no suggestion, no search result and no collection page that uses the Search results block.
- Typesense matches a search to the terms of a Search & Discovery product boost, by the rules [Product boosts](#product-boosts) lists.
- The autocomplete suggests no search terms. Shopify's [predictive search](https://shopify.dev/docs/storefronts/themes/navigation-search/search/predictive-search) can.
- The search results list products only. Shopify's search page lists pages and blog posts too, unless the theme or Search & Discovery's settings limit the [resource types](https://shopify.dev/docs/storefronts/themes/navigation-search/search#query-parameters).
- The search page adds a **Date, new to old** sort, by publish date, which Shopify's search page lacks.
- The search page ignores [`options[unavailable_products]`](https://shopify.dev/docs/storefronts/themes/navigation-search/search#query-parameters) in its URL, which Shopify's search obeys. The app embed's **Sold-out products** setting decides instead.

Languages and markets differ in these ways:

- Products are indexed in the store's primary language, so a translated storefront searches and shows them in that language.
- The app's own text is English until someone adds the language, as [Languages](#languages) describes.
- A product a market does not sell can still show there. Whether a product counts as sold out follows its stock across the whole store.
- On a page in another language, a translated filter value in the URL is dropped, as [Filters](#filters) describes, so the results widen.
- [Currencies](#currencies) lists the differences in prices.

Filters differ in these ways:

- A Search & Discovery value group shows as its separate values, because Liquid does not list a group's members.
- With the filters from Search & Discovery, the search page shows a true or false filter only if Shopify's results for the page's first query have it. On a store past 5,000 products the same goes for every filter, and a page that opens with no query shows none. A later search does not add a filter until the page loads again.
- Values that only Typesense returns, such as those of a later search, come after the merchant's values, as [Filters](#filters) describes.
- A label or swatch chosen in Search & Discovery applies only to the values Liquid lists. A category metafield value outside them gets an empty dashed swatch, not its taxonomy color.

Collection pages that use the Search results block differ in these ways:

- They list only indexed products. A product with an ignore tag, with `[hidden]` in its title or with `[hidden]` in every variant's title is missing from them, though Shopify's collection page shows it.
- **Featured** appears only on a collection sorted manually in the admin.
- On a collection not sorted manually, products that tie in a sort follow the order they were created in, the newest first in a descending sort and among equal best sellers. Shopify can break these ties by the order products joined the collection.
- A product new to the index sorts after the ranked ones until the next [best-selling refresh](#schedules).
- Products past the 25,000th best seller have no rank and sort last, because Shopify's Storefront API stops paginating there.

### Known limit

Shopify allows a query at most 1,000 cost points. The query that reads a product again costs 107 points, plus 9 for each variant metafield definition and 1 for each product metafield definition that Search & Discovery can filter on. For a product with more than 100 variants, each further page of variants costs 91 points plus 11 for each variant definition.

So from 83 variant definitions, a product with more than 100 variants can no longer be read again. From 100 variant definitions, or fewer when product definitions add to the cost, no product can. Webhooks and the products changes reconcile then stop updating those products, and the products **Changes** time on the status page stops moving. Deletes and full reindexes still work.

## Moving from Algolia's Shopify app

The tool reads the catalog the way Algolia's Shopify app does in several places. This table describes what this tool does with each of them.

| From Algolia's app                                                           | In this tool                                                                                                                                                                                                                                                                   |
| ---------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| One record per variant                                                       | One document per variant, shown as one card per product                                                                                                                                                                                                                        |
| The `algolia-ignore` tag                                                     | Leaves the item out of the index, next to `typesense-ignore`. `settings.indexing.ignoreTags` sets the list                                                                                                                                                                     |
| `[hidden]` in a title                                                        | Leaves the product, variant, collection, blog post or page out of the index                                                                                                                                                                                                    |
| Named tags, such as `color:red`, `weight:number:250` and `[Size:S]color:red` | Typed fields in the index for your own queries, when `settings.indexing.namedTags` is on. The storefront does not search or filter them, and a tag that becomes a named tag leaves search and the Tags filter. [docs/configuration.md](docs/configuration.md) gives the syntax |
| Main, secondary, muted and highlight colors                                  | The app embed's four color settings                                                                                                                                                                                                                                            |
| The `beforeInstantSearchProductTemplate` hook                                | The same hook on `typesenseShopify.hooks`, as [Replacing the card](#replacing-the-card) describes                                                                                                                                                                              |
| Facets set up in Algolia's app                                               | The store's Search & Discovery filters, or the block's own set. There is no facet editor                                                                                                                                                                                       |
| Sort replicas                                                                | Sorts on one collection, with no replicas                                                                                                                                                                                                                                      |
| Collection pages                                                             | Keep Shopify's order, manual and best-selling included                                                                                                                                                                                                                         |
| Uninstalling                                                                 | Deletes the store's collections, aliases and search key from the cluster                                                                                                                                                                                                       |
| Rules and synonyms in Algolia's dashboard                                    | Curation sets and synonym sets in Typesense, listed on the indexes, as [Synonyms and curations](#synonyms-and-curations) describes                                                                                                                                             |

These have no counterpart yet:

- the other storefront hooks, and the `algoliaShopify.helpers` and `translations` that Algolia's hook examples call
- query suggestions
- click and conversion events, and analytics
- recommendations
- a "Sync" action on a product in the admin
- indexes per market, and B2B prices

## How it works

```mermaid
flowchart LR
  shopify[Shopify store] -- "webhooks, bulk exports, API reads" --> tool[The tool]
  tool -- "documents, alias swaps" --> typesense[(Typesense cluster)]
  tool -- "storefront config" --> shopify
  shopify -- "theme pages with the config" --> browser[Shopper's browser]
  browser -- "searches with a scoped key" --> typesense
```

The tool is one Node process: the embedded admin page, the webhook receiver and a scheduler. It writes to Typesense with the admin key, and publishes a storefront config with a search-only key into the app's metafields. The theme's app embed prints that config into every page, and shoppers' browsers search Typesense directly with it. No search goes through Shopify or the tool.

### Full reindex

A full reindex reads a resource through a Shopify bulk export, writes it into a new collection and then points the resource's alias at that collection. Search reads the alias, so it never sees a half-built index. Before the alias moves, the new collection takes the synonym sets and curation sets attached to the old one that still exist. A products build also writes the set of [Product boosts](#product-boosts) whole and lists it after them. The old collection is dropped once the alias has moved. The export is staged on local disk and read back a page at a time, so memory holds file offsets and not the export. A reindex runs at the first start, when you choose **Reindex**, and when the index's schema or settings no longer match the tool's.

### Webhooks and reconciles

The tool treats a webhook as a note that something changed. A create or update queues the item's id, and the tool reads the item again from Shopify after 5 seconds without a new change, or 30 seconds after the first, by default. It never trusts the payload's other fields, and a late read never overwrites a newer document. A read of a product older than the newest the tool has seen for it changes nothing, even when that newest read found the product hidden or deleted. The tool keeps the newest `updatedAt` it has seen of each product whose documents it removed in `<namespace>_removed`. A read that finds the product deleted records that newest `updatedAt`, and only a `products/delete` records the time the tool learned of it. A delete runs at once. When it fails, the tool answers with an error and Shopify sends it again.

Webhooks can be lost, and some changes send none: blog posts and pages, a variant metafield set through the API and an edit to a metaobject that products reference. Scheduled reconciles cover both. A changes reconcile reads what changed since the last run, and a full reconcile compares every indexed id with Shopify's. [Schedules](#schedules) gives the times and how long a lost change waits.

### Best-selling order

Each product carries its place in the store's best-selling order. Sales move that order and no webhook reports it, so the tool reads it from Shopify's Storefront API every night, at start and after every products rebuild. Collection pages use it for their best-selling sort.

### Where state lives

The tool has no database. Typesense holds the documents and a `<namespace>_meta` collection with the tool's own records: builds, reconcile bookmarks, schema hashes, the search key and the last delivery of each webhook topic. The record of removed products, which [Webhooks and reconciles](#webhooks-and-reconciles) describes, is the collection `<namespace>_removed`. The app's metafields in Shopify hold the published storefront config. The config file and the environment hold the connection, the settings and the secrets.

Everything else lives in memory, and a restart loses it: the Shopify token, admin sessions, ids waiting to be read again and running builds. The tool requests a new token when it needs one, and the next admin page load signs in again. A reconcile or a rebuild repairs the rest. [Restarts and downtime](#restarts-and-downtime) lists the effects.

### Why one replica

Run exactly one container per store. Before each bulk export, the tool cancels every export it did not start itself, since Shopify allows each app five at a time per store. At start, it drops every build collection that no alias points at and that it is not building. A second replica would cancel the first one's exports and drop its builds. The build locks, the refetch windows and the webhook dedupe live in memory, and each replica would run every schedule.

### Values that don't fit their field

Every import tells Typesense to coerce a value that does not fit its field's type, and to drop the value when it cannot. Typesense drops a value only from an optional field, such as a metafield or named tag field, and indexes the rest of the document. That value is then missing from its filter for that product, and the tool does not count, log or show the drop. A value it cannot coerce in a required field rejects the whole document, which the build counts as failed. Typesense's [Dealing with Dirty Data](https://typesense.org/docs/30.2/api/documents.html#dealing-with-dirty-data) describes `coerce_or_drop`.

## What gets indexed

Each item is left out of the index when any rule in its row holds:

| Item       | Left out when                                                                                                                                                                                                              |
| ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Product    | its status is not active, it is not published to the Online Store, it is a gift card, its publish date is in the future, it has an ignore tag, its title contains `[hidden]`, or every variant's title contains `[hidden]` |
| Variant    | its title contains `[hidden]`                                                                                                                                                                                              |
| Collection | it is not published to the Online Store, it has no products, or its title contains `[hidden]`                                                                                                                              |
| Blog post  | it is not published, its `seo.hidden` metafield is 1, its title or its blog's title contains `[hidden]`, or it has an ignore tag                                                                                           |
| Page       | it is not published, its `seo.hidden` metafield is 1, or its title contains `[hidden]`                                                                                                                                     |

- A product whose `seo.hidden` metafield is 1 stays in the index with `seo_hidden` set. The storefront leaves it out of the autocomplete and the search page, and shows it on collection pages, as Shopify does. Collections ignore `seo.hidden`.
- The ignore tags are `typesense-ignore` and `algolia-ignore` by default, and `settings.indexing.ignoreTags` changes them. Tags match whatever their case and surrounding spaces.
- Blog posts and pages are indexed only with `settings.indexing.articles` and `settings.indexing.pages` on. Collections are indexed unless `settings.indexing.collections` is off.
- A product with a future publish date enters the index the next time the tool reads it after that date. Shopify moves its `updatedAt` when it publishes it, so the next products changes reconcile reads it.
- Descriptions, and the bodies of blog posts and pages, are indexed without markup and cut at 2,000 characters. Words past that point do not match.
- Some keyboards type an accent apart from its letter, such as the Windows Vietnamese layout, which types `ở` as `ơ` and a separate hook. The tool indexes text and sends searches as they were typed. A search typed with its accents apart can miss text typed whole, and the reverse. Whether the two forms match is up to Typesense, and depends on the letters and the store's primary language.
- A variant can be sold when its quantity is above 0, it continues selling when out of stock, or its stock is not tracked. A product is available when any variant left in the index can be sold.

The status page's product lookup names every rule that keeps a given product out.

## Requirements

- Node 22.12 or newer and pnpm through [corepack](https://nodejs.org/api/corepack.html) (`corepack enable`), and the [Shopify CLI](https://shopify.dev/docs/api/shopify-cli) installed globally. You need them to release the app.
- A Shopify app created in the [Dev Dashboard](https://dev.shopify.com/dashboard/) under the organization that owns the store. The tool reads the store with a token from the [client credentials grant](https://shopify.dev/docs/apps/build/authentication-authorization/access-tokens/client-credentials-grant), which works only when the app and the store belong to the same organization. A legacy custom app made in the store's admin does not work, because it authenticates with a fixed token.
- A Typesense cluster running version 30 or newer, and an admin key for it, as [The Typesense key](#the-typesense-key) describes. Shoppers' browsers search the cluster directly, so it needs an https address they can reach.
- A host that runs the Docker image and serves it at a public https URL that Shopify can reach.

## The Typesense key

The tool needs an admin key limited to the actions it calls, with its collection actions limited to the collections of its namespace. [Deployment](#deployment) step 2 creates it from this definition, with the namespace in place of `<namespace>`:

```json
{
  "description": "typesense-shopify",
  "actions": [
    "collections:*",
    "documents:*",
    "aliases:*",
    "synonym_sets:list",
    "curation_sets:list",
    "curation_sets:upsert",
    "curation_sets:delete",
    "curation_sets/items:get",
    "curation_sets/items:upsert",
    "curation_sets/items:delete",
    "keys:create",
    "keys:delete",
    "keys:list",
    "keys:get",
    "debug:list"
  ],
  "collections": ["^<namespace>_.*"]
}
```

The same namespace goes in the config file's `namespace`, as [Configuration](#configuration) describes.

| Action                       | What the tool does with it                                                                                                                |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `collections:*`              | creates build collections, `<namespace>_meta` and `<namespace>_removed`, reads their fields, updates the sets they list, drops old builds |
| `documents:*`                | imports, exports and deletes documents, and reads and writes its own records                                                              |
| `aliases:*`                  | reads, swaps, lists and deletes the aliases                                                                                               |
| `synonym_sets:list`          | finds the synonym sets an index lists that no longer exist                                                                                |
| `curation_sets:list`         | finds the curation sets an index lists that no longer exist                                                                               |
| `curation_sets:upsert`       | writes `<namespace>_boosts` whole in each products build                                                                                  |
| `curation_sets:delete`       | deletes `<namespace>_boosts` on uninstall                                                                                                 |
| `curation_sets/items:get`    | reads the rules in `<namespace>_boosts` before a build or a product update changes them                                                   |
| `curation_sets/items:upsert` | writes the rule of a term whose boosted products a product update changes                                                                 |
| `curation_sets/items:delete` | deletes the rule of a term that no product is boosted for any more                                                                        |
| `keys:create`                | mints the storefront's search key                                                                                                         |
| `keys:get`                   | checks that the search key still exists                                                                                                   |
| `keys:list`                  | finds duplicate search keys, and checks this key's rights for the status page                                                             |
| `keys:delete`                | deletes duplicate search keys, and the search key on uninstall                                                                            |
| `debug:list`                 | reads the server version for the status page                                                                                              |

The status page names any action or collection the key lacks. It cannot check the bootstrap key, or a key whose first four characters another listed key shares.

Typesense applies a key's collection pattern only to requests whose route names a collection, and to the list of collections. This key can therefore also list, create, repoint and delete any alias on the cluster, list every synonym set, create, replace and delete any curation set and its rules, and list and delete any key. Typesense does not limit a new key to the rights of the key that creates it, so `keys:create` can mint a key for every action on every collection. Treat this key like the bootstrap key and keep it in your secret store. If the cluster holds other data that this key must not reach, give the store a cluster of its own.

### The storefront's key

The tool mints its own search key, described `typesense-shopify:<namespace>:search`, with the action `documents:search` on `^<namespace>_(products|collections|articles|pages|queries)(__.*)?$`. That pattern leaves out `<namespace>_meta`. The tool keeps the key's value in `<namespace>_meta` and mints a new one when that key disappears from the cluster.

From it the tool derives a [scoped search key](https://typesense.org/docs/30.2/api/api-keys.html#generate-scoped-search-key), which leaves `recently_ordered_count`, `inventory_quantity`, `variants_inventory_count` and `locations_inventory` out of every response. That key has no expiry, and every storefront page carries it while the app embed is on. Anyone can use it to search every indexed product, variant, collection, blog post and page, and read every other field, such as `sku`, `barcode`, `inventory_policy`, `best_selling_rank`, `seo_hidden` and the metafield fields. A filter can still test the four left-out fields, so stock levels can be probed. Keep data you would not publish out of the metafields Search & Discovery can filter on, and [rotate the search key](#rotate-the-search-key) if you need to revoke it.

Typesense 30 answers cross-origin requests from any origin by default. To limit them, start Typesense with [`--cors-domains`](https://typesense.org/docs/30.2/api/server-configuration.html#cors), listing every origin the storefront is served from with its scheme, such as `https://your-store.myshopify.com,https://www.example.com`. Typesense compares each entry with the request's `Origin` header exactly.

## The app config

`shopify.app.toml` is a template with the scopes and webhooks the tool needs and no `client_id`. You copy it to `shopify.app.<name>.toml`, which git ignores, and make that copy the Shopify CLI's default with `pnpm config:use <name>`. [Deployment](#deployment) step 5 gives the commands.

In your copy, set these keys before `pnpm config:use`, which refuses a file with an empty `client_id`:

- `client_id` to the app's client ID, from **Settings** in the Dev Dashboard
- `name` to the app's name in the admin
- `application_url` to the tool's https URL
- `redirect_urls` to that URL followed by `/auth/callback`

Don't create the file with `shopify app config link`. That command overwrites it with the configuration the Dev Dashboard holds, which lacks the template's scopes and webhooks. The admin URL of the app comes from its `handle`, a separate key, so changing `name` keeps the URL.

When you upgrade, bring the template's scopes and webhooks over to your copy before `pnpm deploy`.

### Scopes

| Scope                                   | What the tool reads with it                                                              |
| --------------------------------------- | ---------------------------------------------------------------------------------------- |
| `read_products`                         | products, variants, collections and metafield definitions, and the bulk exports          |
| `read_inventory`                        | inventory items and levels, to find the products an inventory webhook names              |
| `read_locales`                          | the store's primary language, which sets the title field's language and stemming         |
| `read_publications`                     | the Online Store publication, and whether each product and collection is published to it |
| `read_content`                          | blog posts, blogs and pages                                                              |
| `read_metaobjects`                      | the metaobjects that metafields reference                                                |
| `read_metaobject_definitions`           | the metaobject types that metafield definitions point at                                 |
| `unauthenticated_read_product_listings` | the Storefront API's best-selling order                                                  |

A new scope waits for approval in the store's admin, which asks the next time the app is opened.

### Webhook topics

| Topic                                                             | What the tool does                                                                                                                                                                                                                                                      |
| ----------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `products/create`, `products/update`                              | reads the product again after a quiet window                                                                                                                                                                                                                            |
| `collections/create`, `collections/update`                        | reads the collection again, and the products that joined or left it                                                                                                                                                                                                     |
| `variants/in_stock`, `variants/out_of_stock`                      | reads the variant's product again                                                                                                                                                                                                                                       |
| `inventory_levels/update`                                         | reads the products of the inventory item again                                                                                                                                                                                                                          |
| `products/delete`, `collections/delete`                           | deletes the documents at once. A build running then repeats the delete after it swaps                                                                                                                                                                                   |
| `bulk_operations/finish`                                          | wakes the build waiting on that export                                                                                                                                                                                                                                  |
| `metafield_definitions/create`, `/update`, `/delete`              | after a quiet window, rebuilds products if the fields changed and publishes the storefront config again                                                                                                                                                                 |
| `shop/update`                                                     | reads the store's details again and checks the indexes for drift                                                                                                                                                                                                        |
| `app/uninstalled`                                                 | deletes the store's data from the cluster when `cleanup_on_uninstall` is on, unless the app is installed again. When the Admin API cannot be reached, is throttled or answers with a server error, it keeps the data and fails the delivery, and Shopify sends it again |
| `shop/redact`                                                     | deletes the store's data unless the app is installed again. When the Admin API cannot be reached, is throttled or answers with a server error, it keeps the data and fails the delivery, and Shopify sends it again                                                     |
| `app/scopes_update`, `customers/data_request`, `customers/redact` | answered and ignored. The tool holds no customer data                                                                                                                                                                                                                   |

The tool drops a delivery it has already handled, by its webhook id, for 4 hours. Shopify sends a failed delivery again up to 8 times over 4 hours. When a first try has no answer after 5 seconds, Shopify sends the delivery again a second or two later. While the first try still runs, the tool fails that copy, and Shopify sends another about a minute later. Metaobjects have no subscription, so the products changes reconcile reads the metaobjects changed since its last run.

## Configuration

The tool reads its secrets and a few settings from the environment, and everything else from one JSON file. It does not read `.env`.

| Variable                  | Required | Value                                                                                                                        |
| ------------------------- | -------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `SHOPIFY_API_KEY`         | yes      | the app's client ID, from **Settings** in the Dev Dashboard or `pnpm shopify app env show`                                   |
| `SHOPIFY_API_SECRET`      | yes      | the app's client secret, from the same places                                                                                |
| `SHOPIFY_APP_URL`         | yes      | the tool's public https URL, the same as `application_url` in the app config                                                 |
| `TYPESENSE_ADMIN_API_KEY` | yes      | the key from [The Typesense key](#the-typesense-key)                                                                         |
| `CONFIG_PATH`             | no       | the config file's path, `./typesense-shopify.json` by default                                                                |
| `LOG_LEVEL`               | no       | the lowest level logged: `debug`, `info`, `warn` or `error`. `info` by default                                               |
| `PORT`                    | no       | the port the server listens on. Unset, it takes 3000, or another free port when 3000 is taken                                |
| `HOST`                    | no       | the address the server listens on. Unset, it listens on every address                                                        |
| `TMPDIR`                  | no       | where bulk exports are staged, `/tmp` by default. It must be writable and hold the exports of every enabled resource at once |

The config file holds the store's domain, the cluster's nodes, the namespace, the indexing settings and the clean-up choice. [docs/configuration.md](docs/configuration.md) lists every key with its type and default, and [`typesense-shopify.example.json`](typesense-shopify.example.json) is a starting point.

The tool reads the file once, when it starts, so a change takes a restart. It checks the environment first and then the file, and stops at the first that has a problem, naming every problem in it. The message starts with `invalid environment:`, `cannot read config file (set CONFIG_PATH):` or `invalid config file:`.

Set `namespace` before the first start. It prefixes every collection and alias the tool creates and appears in the search key's description. The admin key's collection pattern must match it. It is a lowercase letter followed by up to 23 lowercase letters or digits. Unset, it is `s` followed by the store's numeric id, which the tool can read only after the install.

## Deployment

Follow these steps in order. The container must run before the install, because Shopify opens the app through it. The theme shows nothing until the installed app has published its config.

1. **Create the Shopify app.** In the [Dev Dashboard](https://dev.shopify.com/dashboard/), open the organization that owns the store, select **Create app** and then **Start from Dev Dashboard**, name the app and select **Create**. The app's **Settings** page shows its **Client ID** and **Client secret**.
2. **Create the Typesense admin key.** Choose the namespace, save the definition from [The Typesense key](#the-typesense-key) as `admin-key.json` with the namespace in place of `<namespace>`, and post it with the cluster's bootstrap key:

   ```sh
   curl "https://<cluster host>/keys" -X POST \
     -H "X-TYPESENSE-API-KEY: <bootstrap key>" -H "Content-Type: application/json" \
     -d @admin-key.json
   ```

   The response holds the key in `value`. Typesense returns it only this once, so store it now.

3. **Get the code.** Clone the repository, check out the release you deploy and install the dependencies:

   ```sh
   git clone https://github.com/typesense/typesense-shopify-app
   cd typesense-shopify-app
   git checkout <release tag>
   pnpm install
   ```

   pnpm prints the packages it installed.

4. **Write the config file.** Copy [`typesense-shopify.example.json`](typesense-shopify.example.json) to `typesense-shopify.json`. Set `shop` to `your-store.myshopify.com`, `typesense.nodes` to the cluster's nodes and `namespace` to the namespace from step 2. The container in step 7 reports any problem in the file when it starts.
5. **Write the app config.** Copy the template:

   ```sh
   cp shopify.app.toml shopify.app.<name>.toml
   ```

   In the copy, set the keys that [The app config](#the-app-config) lists. Then make the copy the default:

   ```sh
   pnpm config:use <name>
   ```

   The CLI prints `Using configuration file shopify.app.<name>.toml`.

6. **Release the app.** If you ran `pnpm dev` against this store, first remove the dev preview it left there with `pnpm shopify app dev clean --store your-store.myshopify.com`. Run `pnpm deploy` and confirm the release. It builds the storefront bundle and releases an app version with the scopes, webhooks and theme app extension. The app's **Versions** page in the Dev Dashboard shows the new version as active.
7. **Start the container**, as [The container](#the-container) shows. Until the app is installed, its log shows `startup step failed` for the steps that need Shopify, because Shopify gives the tool no token yet.
8. **Install the app.** In the Dev Dashboard, open the app, select **Install app** on its **Installs** card, choose the store and select **Install**. Shopify opens the app in the store's admin, and the status page shows a running build for each enabled index. Wait until each one shows **done**.
9. **Set up the theme.** In the theme editor:
   1. Under **App embeds**, turn on **Search**, and turn off the embeds of other search apps.
   2. On the **Search** template, add the **Search results** app block.
   3. On each collection template, add the **Search results** app block in a section of its own, right after the section that lists the products.
   4. Select **Save**.

   Search for a product on the storefront. The search page shows the app's product cards and the store's Search & Discovery filters, and typing in the header's search box opens the suggestions. [The theme](#the-theme) describes every setting.

### The container

No image is published, so build one from the release you deploy. Run exactly one container for the store, as [Why one replica](#why-one-replica) explains.

1. In the repository, build the image:

   ```sh
   docker build -t typesense-shopify .
   ```

2. Make `typesense-shopify.json` readable by uid 1000, the image's `node` user.
3. Start the container with the four required variables and the config file. Its `/tmp` must have room for the bulk exports of every enabled resource at once, which the first start and **Reindex all** build together. The tool unlinks each export file once it opens it, so `ls` and `du` do not show it, while `df` counts its space until the build ends or the process stops.

   ```sh
   docker run -d --name typesense-shopify -p 3000:3000 \
     -e SHOPIFY_API_KEY="<client id>" -e SHOPIFY_API_SECRET="<client secret>" \
     -e SHOPIFY_APP_URL="https://<the tool's host>" -e TYPESENSE_ADMIN_API_KEY="<admin key>" \
     -e CONFIG_PATH=/config/typesense-shopify.json \
     -v "$PWD/typesense-shopify.json:/config/typesense-shopify.json:ro" \
     typesense-shopify
   ```

   `docker logs typesense-shopify` shows the tool's [log](#logs).

4. Serve the tool's URL over https through a proxy in front of port 3000. `https://<the tool's host>/healthz` answers `ok`.
5. Point your platform's health check at `/healthz`. It answers `ok` while the process serves, whatever Typesense and Shopify answer. The image's own health check calls it every 30 seconds.

A change to the config file takes `docker restart typesense-shopify`. A change to an environment variable takes `docker stop typesense-shopify`, `docker rm typesense-shopify` and the `docker run` command again.

## The theme

The app's theme app extension adds two things to the theme editor:

- the app embed **Search**, which loads the autocomplete on every page and holds the settings the results share
- the app block **Search results**, which goes on the search and collection templates and draws the results

Neither shows anything until the tool has published its storefront config, which it does at each start once the app is installed. The block reads the config the embed prints, so with the embed off the page shows the theme's own results. On a collection page other than Shopify's built-in `/collections/all`, the block also needs `settings.indexing.collections`, which is on by default.

The browser tests run on Dawn 16.1.1, Horizon 4.4.0, Debut, Prestige and Impulse, each with the default **Search inputs**. A vintage theme such as Debut has no JSON templates, which app blocks need, so it gets the autocomplete and not the Search results block.

### Theme settings

The app embed **Search** has these settings, in the theme editor's order:

| Setting               | Default                                   | What it does                                                                                                                                                                                                                                                                                                          |
| --------------------- | ----------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Search inputs**     | `form[action$="/search"] input[name="q"]` | A CSS selector of the theme's search inputs that get the autocomplete. The default matches the search forms of every tested theme                                                                                                                                                                                     |
| **Sold-out products** | **Show last**                             | Where the autocomplete and the search page put a product none of whose indexed variants can be sold. **Show last** lists it after the others when sorted by relevance, and leaves it in place under the other sorts. **Hide** leaves it out, and out of the filter counts. **Show in place** leaves it where it ranks |
| **Main color**        | the theme's                               | Suggestion headings and the row that opens all results, the button that shows the filtered results, checked filters, the price slider and the current page                                                                                                                                                            |
| **Secondary color**   | the theme's                               | Text                                                                                                                                                                                                                                                                                                                  |
| **Muted color**       | the theme's                               | Vendors, product types, compare-at prices, counts and no-results messages                                                                                                                                                                                                                                             |
| **Highlight color**   | the theme's                               | Words that match the search                                                                                                                                                                                                                                                                                           |

Collection pages keep sold-out products in place whatever **Sold-out products** says. Set it to match Search & Discovery's out-of-stock setting, because the app cannot read that.

The four colors sit under **Colors**. An empty color derives from the text color, which is the theme's unless **Secondary color** is set.

The app block **Search results** has these settings:

| Setting                   | Default                | What it does                                                                                                                                                                                                                                                                                                                                                             |
| ------------------------- | ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Theme results to hide** | empty                  | A CSS selector of the theme's own results. Empty hides every other section of the search template, or only the section directly before the block's on a collection template                                                                                                                                                                                              |
| **Filters**               | **Search & Discovery** | **Search & Discovery** shows the filters set up in Shopify's Search & Discovery app. **This app's own** shows vendor, product type, tags, price, options, availability, category and every metafield Search & Discovery can filter on                                                                                                                                    |
| **Empty filter values**   | **Show at the end**    | Where a value goes that no product has once the shopper filters: **Show at the end**, **Hide** or **Show in default order**. It applies on collection pages, but not to a translatable filter on a page in another language, or to a filter for which Typesense returns 250 values or more. Match Search & Discovery's Empty values setting, which the block cannot read |

### Autocomplete

- It attaches to each input that **Search inputs** matches when its script runs. An input the theme adds later gets no autocomplete.
- It searches from the first character, 200 milliseconds after the last keystroke, with one request to Typesense.
- It lists up to 3 collections, 6 products, 2 pages and 2 blog posts, in that order, then a row that opens the search page for the terms. Pages and blog posts show only when indexed. With no match it shows "No results for" and the terms.
- Products show one row per product, with an image, the highlighted title, the vendor and the price or price range. They follow **Sold-out products** and [Product boosts](#product-boosts), and leave out products that `seo.hidden` hides.
- Products match on these fields, with these weights: `title` 8, `variant_title` 6, `vendor` 5, `product_type` 5, `tags` 4, `handle` 3, `sku` 3, `barcode` 3 and the description 1. Collections match on their title, handle and description, and pages and blog posts on their title.
- The arrow keys move through the rows. Enter opens the marked row, or submits the theme's form when none is marked. Escape empties the input and closes the list, and the next Escape reaches the theme.
- The theme's own predictive search never runs for these inputs. On Debut, with the theme's own product suggestions turned on, the clear button of the search page's field no longer follows typing.

### Search results

The block runs on the search page, and on a collection page when collections are indexed. On Shopify's built-in `/collections/all` page it runs always and lists the whole catalog. A collection the merchant creates with the handle `all` replaces that page and needs collections indexed like any other. It never runs on a collection filtered by a tag in its path, such as `/collections/shoes/red`, or on the vendor and product type pages under `/collections`.

On the search template the block hides every other section, the theme's search box included, and draws its own box. On a collection template it hides only the section directly before its own, and the header, the footer and the other sections stay. A collection description that the theme draws only inside the hidden section, as Impulse does, shows above the results. Once Typesense first answers, the block removes the hidden theme results from the page, which stops theme scripts that keep loading more of them.

- A card shows the product's image, the highlighted title, the product type and vendor, and the price. A page holds 24 products, with numbered pages, two on each side of the current one.
- A compare-at price above the price follows it struck through. A card that stands for a product strikes the lowest of its variants' compare-at prices when that is above the lowest of their prices, as [Dawn's card](https://github.com/Shopify/dawn/blob/main/snippets/price.liquid) strikes Liquid's [`product.compare_at_price`](https://shopify.dev/docs/api/liquid/objects/product) against `product.price`. The two can belong to different variants. When a product's card strikes a price and its variants' prices differ, it shows "From" and the lowest price, as Dawn's does. With nothing struck it shows the lowest and the highest price. A card for a variant strikes the variant's own compare-at price. Horizon's own card strikes the compare-at price of the selected or first available variant against that variant's price, and it can differ from ours.
- The URL keeps Shopify's own parameters, such as `q`, `page`, `sort_by` and `filter.v.price.gte`.
- A collection page also shows the products that `seo.hidden` hides from search, as Shopify's does.

### Filters

With **Filters** set to **Search & Discovery**, a collection page reads the collection's filter list from Liquid, and the search page reads the store's list. The search page adds the true or false filters that only its first query's results have. The block drops a filter the index cannot serve. The index serves availability, price, vendor, product type, tag, category, every product option and every metafield definition Search & Discovery can filter on.

- Values keep the merchant's order and labels. Values only Typesense finds come next, by count and then by name.
- A filter combines its values with AND where Search & Discovery does. A swatch filter shows each value's image, or its color, or an empty dashed swatch.
- A list shows 10 values, then **Show more** and **Show less**.
- With **This app's own**, the block shows vendor, product type, tags, a price slider, up to 10 option lists, availability with **In stock** and **Out of stock**, category and every metafield filter but `seo.hidden`. A collection of more than 5,000 products, for which Shopify lists no filters, gets this set too. The search page has no such fallback.
- The price filter is left out when the shopper pays in a currency other than the store's.
- On a page in another language, the block drops from the URL and the search each option, product type or text metafield value that the index does not hold, such as a translated option value. Option values list under their names in the store's primary language.
- Picking an option, price or availability value, or any variant metafield value, turns each card into the matching variant, with its image, price and link.
- Below 750 pixels wide, the filters open in a full-screen dialog from a **Filters** button. From 750 pixels they sit in a column beside the results.

### Sorts

The search page sorts by **Relevance**, **Price, low to high**, **Price, high to low** or **Date, new to old**. The price sorts use each product's lowest price, and the date sort uses the publish date.

A collection page lists the theme's sort options under Shopify's names in the page's language, and starts in the collection's default sort. Ties follow the manual order on a collection sorted manually, and the order products were created in elsewhere. A descending sort, and the best-selling sort, put tied products in the reverse of that order. In the date sorts a collection page uses the creation date. If the collection's default sort is one the index cannot serve, the page shows the theme's results.

### Product boosts

A product boosted in Search & Discovery comes first for its search terms while it can be sold, in the autocomplete and on the search page under **Relevance**. Products boosted for the same term keep their relevance order. The tool keeps curation rules for each term in the set `<namespace>_boosts`, and Typesense compares the search with the term.

- The whole search must match the term. Extra spaces don't count, and a hyphen counts as a space. `snowboards`, `SNOWBOARD` and `Snowboard` match the term `Snowboard`, and `t shirt` and `T-SHIRT` match `t-shirt`. `tshirt` doesn't.
- Typesense 30.2 folds letter case and accents in Basic Latin, Latin-1 Supplement, Latin Extended-A and fullwidth Latin, `Ŋ` aside, and in Turkish. `creme` and `CRÈME` match `crème`, `lodz` matches `Łódź`, and `ıstanbul` and `ISTANBUL` match `İstanbul`.
- Elsewhere letter case and accents count, letter by letter. That includes most of Latin Extended-B and Latin Extended Additional, which hold the Vietnamese letters, `Ə` and `ẞ`, and all of Greek, Cyrillic and Armenian. The tool writes each term in lowercase, and a search must type each of these letters in lowercase with the term's accents. The letters around them still fold. `phở`, `PHở`, `əla`, `сноуборд` and `παπούτσια` match the terms `Phở`, `Əla`, `Сноуборд` and `Παπούτσια`, and `PHỞ`, `pho`, `ƏLA`, `Сноуборд` and `παπουτσια` don't. `Việt NAM` matches `Việt Nam`, and `VIỆT NAM` doesn't.
- A term matches searches typed as the merchant typed it, and searches with its accents joined where Unicode's composed form (NFC) joins them, each with the folding above. `crème`, `CRÈME` and `creme` match the term `Crème` typed with its accent apart. NFC never joins some letters, such as `ज़` and `फ़` in Hindi, `য়` in Bengali, `שׁ` in Hebrew and Greek letters with an oxia. A search typed with one of these letters joined matches only a term typed the same way. A search typed with its accents apart, as the Windows Vietnamese layout types `ở`, can miss a term typed whole. `crème` and `phở` typed that way get no boost from the terms `Crème` and `Phở`.
- A term with no letter or number, such as `&` or `🏂`, gets no rule. Neither does a term of modifier letters such as `ʼ` and `ˈ`, some of which Typesense drops.
- A longer search such as `oxygen snowboard`, the start of a term such as `snow` and a misspelling such as `snowbaord` get no boost.
- Typesense 30.2 stems the search and the term with its English stemmer, whatever the store's language. The stemmer goes past plurals, and a boost for `running` applies to `run`.
- Terms that stem alike but are written differently, such as `Snowboard` and `snowboards`, get a rule each, and a search that matches both boosts the products of only one.
- With **Sold-out products** set to **Show in place**, a search that matches a term lists sold-out products last. The setting lives in the app embed, which the tool's server does not read.
- Under the price and date sorts the search page sends the curation tag `<namespace>_sorted`. Typesense then skips every rule without that tag, the boosts and your own rules alike. To keep one of your rules there, tag it `<namespace>_sorted`. Collection pages send no tag.
- A rule of yours that matches the same search, in a set listed before `<namespace>_boosts`, stops the boost, unless its `stop_processing` is `false`. Then its pins apply and the boost orders the other products.

Saving a boost changes the product's `updatedAt`, and the next products changes reconcile reads the product again at the latest, as [Schedules](#schedules) describes. A read of the product older than the newest the tool has seen leaves its boosts as they are. That holds when the late read finds the product hidden, and when the newest read hid or deleted it. Each products rebuild writes `<namespace>_boosts` again from Shopify. Edit boosts in Search & Discovery, not in the set.

### When Typesense cannot be reached

The block hides the theme's results until Typesense first answers. The theme's results come back in any of these cases:

- the block's script fails to load
- the app embed's config is missing or has an unknown version
- the products' option names cannot be read
- in a language other than the store's primary one, the filter values in the URL cannot be checked
- the collection's default sort is one the index cannot serve
- the first search fails

The results page tries the nearest node first and then each node, with 5 seconds per attempt. So the theme's results can take several seconds to come back. If a later search fails, the last results stay, dimmed, under "Search is not available right now. Try again in a moment." until a search answers.

The autocomplete tries the nearest node first and then each node in order. It moves on when a request fails, when a node answers with a server error, and when a node has not answered in full after 5 seconds, as the results page does. When the products search fails, the list closes and the error goes to the browser's console, and the theme's own suggestions stay off.

### Currencies

In a market whose currency is not the store's, the autocomplete and the search results show each product at the price its product page shows there, fixed prices and rounding included. The shopper's browser asks Shopify's Storefront API for those prices on the store's own domain, without a token. On a store with a password, that works once the visitor has entered the password. Each price shows a moment after the results, and stays empty if the request fails.

- A product's price range there spans all its variants, `[hidden]` ones included, as the theme's product cards do.
- The compare-at prices on the search results come from the Storefront API too.
- Shopify's search shows no price filter in such a market, and neither do the search results.
- The price sorts follow the store's own prices. Where a market sets fixed prices, a sort by price can put a product out of order against the price it shows.
- A market that keeps the store's currency but sets its own prices, through an adjustment or fixed prices, shows the store's prices.

### Languages

The storefront text comes in English. A store language with no file of its own in `extensions/theme-app/locales/` shows the English text, and merchants cannot change it in Shopify's admin.

- The app marks its text with the language of the file it came from. On a store whose language has no file, browsers and screen readers treat that text as English. The shopper's search terms inside it keep the page's language.
- The page's language also covers the screen reader names of the suggestions list and the filter column, and the placeholder of the results page's search box.
- InstantSearch's own screen reader labels on the results page, such as its pagination's "Previous Page", stay English in every language.
- On a right to left store, the autocomplete and the results follow the direction the theme sets on the page, as Horizon does. English text such as a product title keeps its word order, and the price slider runs left to right.

#### Add a language

To add a language, or to change the wording in one:

1. Copy `extensions/theme-app/locales/en.default.json` to a file named after Shopify's code for the language, such as `fr.json` for French or `pt-BR.json` for Portuguese (Brazil). To change an existing language, open its file instead.
2. Set `language` in it to that code.
3. Translate each text. Keep the placeholders. `{{ terms }}` is the words the shopper typed, `{{ number }}` a count and `{{ price }}` a price. A plural form that covers one number, such as Polish `one` or Arabic `two`, may leave `{{ number }}` out.
4. `count` and `show_results` have one key per plural form, from `count_zero` to `count_other`. Translate the forms the language uses in the [CLDR plural rules](https://www.unicode.org/cldr/charts/latest/supplemental/language_plural_rules.html), such as `one`, `many` and `other` for French. Delete the others, or translate them too for browsers with older plural rules. The English file keeps all six, because Shopify's theme check wants a key for each one the blocks print.
5. Run `pnpm test`. It names each of these problems:
   - a key the file lacks or should not have
   - an empty text
   - a placeholder the text drops or adds
   - a `language` other than the file's code
   - a file named after a code that Shopify never serves, or that Node's `Intl` has no plural rules for
6. Release the app with `pnpm deploy`. The storefront shows the new text in that language.

### Replacing the card

A developer can draw the search results' cards, on the search page and on collection pages, through the `beforeInstantSearchProductTemplate` hook. It takes the arguments of [Algolia's hook of that name](https://www.algolia.com/doc/integration/shopify/building-search-ui/instantsearch-hooks#beforeinstantsearchproducttemplate) and registers the same way, on `typesenseShopify.hooks` once the app sends `typesense.hooks.initialize`. A hook written for Algolia's app runs once it reads only the fields listed below and calls neither `algoliaShopify.helpers` nor `translations`.

Put the hook in a file in the theme's assets, such as `typesense_custom_hooks.js`, and load it from `theme.liquid` as [Algolia's guide](https://www.algolia.com/doc/integration/shopify/building-search-ui/frontend-custom-events#add-custom-hooks) loads its hooks file:

```js
document.addEventListener("typesense.hooks.initialize", () => {
  typesenseShopify.hooks.registerHook(
    "beforeInstantSearchProductTemplate",
    (defaultTemplate, hit, html, components) => {
      if (hit.product_type === "") {
        return defaultTemplate;
      }
      return html`<a href="${Shopify.routes.root}products/${hit.handle}">
        <p>${components.Highlight({ attribute: "title", hit })}</p>
        <p>${hit.product_type}</p>
      </a>`;
    },
  );
});
```

- `defaultTemplate` is the app's card. Returning it keeps the card, with the shopper's prices in another currency.
- `html` and `components` are what InstantSearch gives its own templates. `components.Highlight` marks the matched words.
- A fifth argument stands in for Algolia's `trackSearchAttribution` and does nothing.
- The app sends `typesense.hooks.initialize` once, when its own script runs. A script that loads later misses it and calls `typesenseShopify.hooks.registerHook` directly.
- A hook registered after the results show draws them again.
- When the hook throws, or a component in the markup it returns throws while InstantSearch draws it, that product gets the app's card and the other cards stay the hook's. The error goes to the browser's console once for each product.

The hit holds these fields. Prices are in the store's currency, whatever the shopper pays in.

| Field                                                            | What it holds                                                                                    |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `id`, `objectID`                                                 | the variant's id                                                                                 |
| `handle`, `title`, `vendor`, `product_type`                      | the product's                                                                                    |
| `price`, `compare_at_price`                                      | the variant's price and compare-at price. `compare_at_price` is left out where none is set       |
| `variants_min_price`, `variants_max_price`                       | the lowest and highest price of the product's variants                                           |
| `variants_compare_at_price_min`, `variants_compare_at_price_max` | the lowest and highest compare-at price among the variants, left out where none has one          |
| `image`                                                          | the variant's image, or the product's where the variant has none. Left out where neither has one |
| `product_image`                                                  | the product's image, left out where it has none                                                  |
| `product_available`                                              | `false` where no variant can be sold                                                             |
| `_highlightResult.title`                                         | the title with the matched words marked, which `components.Highlight` reads                      |

## Synonyms and curations

The tool adds no synonyms, and its only curation rules are the boosts in `<namespace>_boosts`, as [Product boosts](#product-boosts) describes. Keep your own in Typesense, in Typesense Cloud's dashboard or through the [synonyms](https://typesense.org/docs/30.2/api/synonyms.html) and [curation](https://typesense.org/docs/30.2/api/curation.html) API, and list them on the indexes the storefront searches. Products are indexed in the store's primary language, and rules and synonyms apply alike in every language and market.

### List a set on an index

An index uses the synonym sets and curation sets it lists in `synonym_sets` and `curation_sets`. Each index is an alias, `<namespace>_products`, `<namespace>_collections`, `<namespace>_pages` or `<namespace>_articles`, that points to the collection of its latest build. Read the collection's name from the alias:

```shell
curl "https://<host>/aliases/<namespace>_products" -H "X-TYPESENSE-API-KEY: <admin key>"
```

It answers `{"collection_name": "<namespace>_products__1767225600000", "name": "<namespace>_products"}`. Update that collection by its name:

```shell
curl -X PATCH "https://<host>/collections/<namespace>_products__1767225600000" \
  -H "X-TYPESENSE-API-KEY: <admin key>" -H "Content-Type: application/json" \
  -d '{"synonym_sets": ["store-synonyms"]}'
```

Typesense 30.2 applies an update sent to the alias, and a restart can undo it. Send `curation_sets` in an update of its own, as `{"curation_sets": ["product-rules"]}`. Typesense answers 404 to an update that names a set it does not have. With one list, nothing changes. With both, the synonym list has already changed when Typesense finds a wrong curation set name. Each list you send replaces the one the index had. Keep `<namespace>_boosts` last in the products index's `curation_sets`, because without it boosts stop until the next products rebuild. Each rebuild carries both lists to its new collection. That collection has a new name, and your next update starts from the alias again.

A synonym set can go on all four indexes. Give the products index a curation set of its own. On another index, a rule that sorts by a product field fails the search, and a rule that replaces the query replaces it there too.

### Synonyms

- Typesense applies a synonym only in the locale of `title`, the first field the storefront searches. Give each synonym the `locale` that `GET /collections/<namespace>_products` shows on its `title` field. Copy it from there, not from the store's language code. Shopify and Typesense name some languages differently, and Norwegian is `nb` in Shopify and `no` on `title`. A synonym with any other locale, or none, does nothing. If `title` has no locale, leave it out.
- When `title` has `stem` on, as it does in English, Typesense stems a synonym's words as it stems titles and then looks for those stems in every field. A synonym that leads to a word whose stem is not the word itself, such as `gaming` with the stem `game`, finds it in titles but not in `vendor`, `tags` or the other fields.
- Where `title` has the locale `el`, `ru` or `sr`, the bullet above does not hold. A synonym can find nothing, not even in titles, depending on how its words stem and how they are spelled. After you add a synonym, search the storefront for each of its words and check that the products you expect show.
- While an index lists a deleted synonym set, every search of that index fails, in the autocomplete and the results alike. The cluster check unlinks deleted sets at each start, hourly and at each status page load, and logs `deleted set unlinked from the live collection`. Unlink a set before you delete it.

### Curation rules

- Typesense reads the curation sets in the order the index lists them, and each set's rules in the order of their ids. The first rule that matches stops the rest, unless its `stop_processing` is `false`. When two rules pin products to the same position, the first one keeps it.
- The products index lists `<namespace>_boosts` last. A rebuild puts it back last, after your sets.
- A document's `id` is a variant's id, and the storefront shows one card for each product. A pinned product's card takes the smallest of its variants' positions in `includes`, and other products fill every position no card took. To pin products, put one variant of each at its card's position. Then list every other variant of those products after the last pinned card, each at a position of its own. For a three-variant product on card 1 and a two-variant product on card 2, that is one variant of each at 1 and 2, and the other three at 3, 4 and 5.
- A pinned product with a variant left out of `includes`, or with two variants at one position, adds one to the count of results the storefront shows and pages by, and the last page can come up empty. When such a variant ranks before the pinned card, the product also shows twice.
- Hiding a variant leaves the card up through another variant. To hide a product, list every one of its variants in `excludes`.
- A pinned product shows even where the shopper's filters, `seo.hidden` or **Sold-out products** set to **Hide** leave it out, unless the rule sets `filter_curated_hits` to `true`.

### Where a rule applies

Each product search the storefront sends names a preset:

| Where             | Preset                        |
| ----------------- | ----------------------------- |
| the autocomplete  | `<namespace>_autocomplete`    |
| the search page   | `<namespace>_search`          |
| a collection page | `<namespace>_collection_page` |

The tool creates none of them, and Typesense ignores a preset that does not exist. A [preset](https://typesense.org/docs/30.2/api/search.html#presets) fills in the parameters the request leaves out. Where both set one, the request wins, apart from `filter_by`, which Typesense joins to the request's with `&&`. The autocomplete's collection, page and blog post searches name no preset.

To limit a rule to some of these places, tag it with them, using `autocomplete`, `search` and `collection_page`, as in `["search", "autocomplete"]`. Then have each place's preset send its tag, such as `"curation_tags": "search"` in `<namespace>_search`.

- Once a preset sends `curation_tags`, only rules with one of its tags apply there. Rules with no tags, and rules tagged `*`, stop applying in that place.
- Under the price and date sorts the search page sends `<namespace>_sorted` as `curation_tags`, which replaces the preset's, as [Product boosts](#product-boosts) describes.
- With several tags in `curation_tags`, a matching rule tagged with exactly those tags stops every rule that holds only some of them.
- A preset's `synonym_sets` adds to the sets the index lists.
- Write `curation_tags` and `synonym_sets` as text, with the names separated by commas. A preset that holds a list saves, and then every search that names it fails. So does a preset whose `synonym_sets` names a deleted set, and the cluster check does not change presets.

### One collection page

A rule with no query whose `rule.filter_by` is `collection_ids:=[<collection id>]` applies on that collection's page in every sort, until the shopper picks a filter. The id is the number at the end of the collection's address in the Shopify admin. Typesense compares the filter as text, and it has to match exactly, with no spaces. If `<namespace>_collection_page` sends `curation_tags`, tag the rule with `collection_page` too. Keep `filter_by` out of that preset, as Typesense joins it to the page's filter before it compares, and the rule's text then no longer matches.

```json
{
  "id": "coats-first",
  "rule": { "filter_by": "collection_ids:=[501]" },
  "includes": [
    { "id": "<the coat's first variant id>", "position": 1 },
    { "id": "<the coat's second variant id>", "position": 2 }
  ]
}
```

No such rule reaches `/collections/all`, which sends no collection filter.

## Operating

### The status page

Open the app in the store's admin to see the status page. It shows times in UTC, and reloads every 5 seconds while a build or a reconcile runs. Each load also runs the cluster check, which unlinks deleted synonym and curation sets and rebuilds an index whose schema or settings drifted, as the hourly run does.

| Part                       | What it shows                                                                                                                                                                                                                                                                                                                                                                                                                   |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Configuration problems** | a node that does not answer or is not ready, an admin key that lacks an action or a collection, or one that cannot list keys. It checks `typesense.nodes` and `typesense.nearest_node`, not the `storefront` nodes                                                                                                                                                                                                              |
| **Cluster**                | **Healthy**, **Not ready** when a node reports it has not caught up, **Error** when the last check failed, with the error, or **Not probed**. Also the Typesense version, the nodes and the time of the last check                                                                                                                                                                                                              |
| **Indexing**               | a row each for **Products**, **Collections**, **Blog posts** and **Pages**, with **Off** when the config file turns the resource off, and the number of items waiting to be read again. **Documents** gives the count or **Not built**. **Build** gives what the running build is doing and how many documents it has written, or the last build's status and time. **Last reconcile** gives the **Changes** and **Full** times |
| **Product lookup**         | for a product id, handle or `/products/<handle>`, whether the product is indexed, every rule that keeps it out, and its documents with their variant, SKU, price, availability and update time                                                                                                                                                                                                                                  |
| **Recent builds**          | the 20 newest finished builds of each resource, with status, reason, documents written and failed, start and end times, and error lines                                                                                                                                                                                                                                                                                         |
| **Webhooks**               | the last time each topic arrived, recorded at most once a minute                                                                                                                                                                                                                                                                                                                                                                |

| Action             | What it does                                                                                                                    |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------- |
| **Reindex all**    | builds every enabled index again from a full export, then switches search to it                                                 |
| **Reindex**        | does the same for one resource. It is disabled when the resource is off                                                         |
| **Cancel**         | stops a running build before it switches search to the new index. A cancelled first build starts again at the next hourly check |
| **Reconcile now**  | runs the changes reconcile of every resource now                                                                                |
| **Full reconcile** | compares every indexed id of every resource with Shopify's, adds what is missing and removes what was deleted                   |

A build goes through `pending`, `running` and `swapping` to `done`, `failed` or `cancelled`. Only one build per resource runs at a time.

### Schedules

All times are UTC.

| When                                                                      | What runs                                                                                                                                                                                                                                                                            |
| ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| every `shopify.reconcile.content_interval_minutes` minutes, 15 by default | the products changes reconcile, and the blog posts and pages changes and full reconciles                                                                                                                                                                                             |
| hourly, at minute 0                                                       | the cluster check, which unlinks deleted synonym and curation sets and rebuilds an index whose schema or settings drifted. While the app is installed, also a build of every missing index and the storefront config published again. A status page load runs only the cluster check |
| daily at 03:00                                                            | the best-selling refresh                                                                                                                                                                                                                                                             |
| daily at 03:30                                                            | the collections changes reconcile                                                                                                                                                                                                                                                    |
| Sundays at 04:00                                                          | the products and collections full reconciles                                                                                                                                                                                                                                         |

A change whose webhook was lost waits for the next run that covers it:

| Lost change                                  | Repaired by                                              |
| -------------------------------------------- | -------------------------------------------------------- |
| a product created or edited                  | the next products changes reconcile                      |
| a collection created or edited               | the next 03:30 run                                       |
| a product or collection deleted              | the Sunday 04:00 run, or **Full reconcile**              |
| a blog post or page added, edited or deleted | the next content run, which reads them without a webhook |

A reconcile still running makes the next scheduled one of its kind skip. A run missed while the tool was down does not run later.

### Restarts and downtime

At each start, once the app is installed, the tool runs these steps in order:

1. read the store's details
2. check the search key, or mint one
3. publish the storefront config
4. drop the builds that a stop or a crash cut short
5. check the cluster, and rebuild an index whose schema or settings drifted
6. refresh the best-selling order
7. build every missing index

The steps run again on the first admin page load after a start. A step that fails is logged with its name.

- There is nothing to back up. If the cluster loses the store's collections, the next start builds every missing index and mints a new search key.
- A restart loses the ids waiting to be read again, and the admin sessions. The next changes reconcile reads the ids, and the next admin page load signs in again.
- On `docker stop` the tool cancels its running builds and exports and exits, and search stays on the previous index. If the process is killed before it exits, the next start marks the build failed and drops its collection.
- Downtime loses no edits. Each changes reconcile starts from its last run's start, so the first run after a restart covers the downtime. Shopify delivers the webhooks it could not deliver again, for up to 4 hours. A delete whose webhook gave up waits for the full reconcile that [Schedules](#schedules) lists.
- A first build that fails is tried 3 more times. Each hourly check then starts it again, with the same 3 retries, until it is built.

### Logs

The tool writes one JSON object per line to stdout, with `time`, `level`, `msg` and the fields of the message. `LOG_LEVEL` sets the lowest level written. Lines of a task carry `task`, and lines of a webhook carry `topic` and `webhookId`.

Two libraries add plain text lines that `LOG_LEVEL` does not change. The server under the tool, `react-router-serve`, writes one when it starts listening and one per HTTP request, such as `GET /healthz 200`. Shopify's app library writes its own notes as plain text too. A log pipeline that parses JSON must skip every line that is not JSON.

| Message                                                          | Meaning                                                                                                                                                                   |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `store data removed`                                             | the uninstall or redact clean-up finished. `store data partly removed` lists what failed, and Shopify sends the webhook again                                             |
| `store data kept, the app is installed`                          | an uninstall or redact found the app installed again and deleted nothing                                                                                                  |
| `store data kept, the install could not be checked`              | the Admin API could not be reached, was throttled or answered with a server error. The delivery fails and Shopify sends it again                                          |
| `store data kept until shop/redact, cleanup_on_uninstall is off` | an uninstall with `cleanup_on_uninstall` off. `shop/redact` deletes the data 48 hours later, unless the app is installed again                                            |
| `startup step failed`                                            | the step in `step` failed at a start. The hourly check logs it too, for `missing aliases`. Before the install and after an uninstall this is expected                     |
| `task failed`                                                    | a task failed, after its retries when another try could help. Before the install and after an uninstall, the probe and the reconciles fail this way at each scheduled run |
| `documents not written`                                          | Typesense rejected some documents of a build                                                                                                                              |
| `products built without the best-selling order`                  | the build could not read the order, and the next refresh adds it                                                                                                          |
| `deleted set left off the new collection`                        | the old collection still listed the set in `name`, which no longer exists                                                                                                 |
| `deleted set unlinked from the live collection`                  | the index listed the set in `name`, which no longer exists. Until then a deleted synonym set failed every search of the index                                             |
| `webhook failed, shopify sends it again`                         | a delivery failed and Shopify will retry it                                                                                                                               |
| `webhook still running, shopify sends it again`                  | a delivery came again while its first try still ran, and the tool failed the copy. A later copy runs it again if the first try failed                                     |
| `scheduled reconcile skipped, the last run is still going`       | a reconcile took longer than its interval                                                                                                                                 |

### Retries

| What                                                            | Retries                                                                                                                                                                                                                |
| --------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Typesense requests                                              | 3 more tries, 1 second apart, after a server error or a lost connection. Each attempt other than an import is bounded by `typesense.connection_timeout_seconds`                                                        |
| Typesense imports                                               | each request is bounded by `typesense.import.timeout_seconds`, client retries included. After a 502, 503 or 504 or a lost connection, more tries follow 10 to 60 seconds apart within `typesense.import.retry_seconds` |
| Shopify Admin and Storefront API requests                       | 5 more tries from half a second, doubling, after throttling, a server error or a lost connection                                                                                                                       |
| Builds, reads, reconciles and publishing                        | 3 more tries, after about 30 seconds, 1 minute and 2 minutes                                                                                                                                                           |
| The `app/uninstalled`, `shop/redact` and `shop/update` webhooks | none. Shopify delivers a failed webhook again                                                                                                                                                                          |

### Failure modes

| Situation                                                    | What shows                                                                                                           | What to do                                                                                                                                |
| ------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| A bad environment or config file                             | the process exits at start with the problems named                                                                   | fix them and start again                                                                                                                  |
| The app is not installed yet                                 | `startup step failed` for the steps that need Shopify                                                                | install the app                                                                                                                           |
| Typesense cannot be reached                                  | **Error** under **Cluster**, and an unreachable node under **Configuration problems**                                | check the nodes and the network                                                                                                           |
| The admin key lacks rights                                   | the missing actions under **Configuration problems**                                                                 | create the key as [The Typesense key](#the-typesense-key) shows                                                                           |
| The Online Store sales channel is missing                    | products and collections builds fail without a retry. A first build is tried again at each hourly check              | add the Online Store channel                                                                                                              |
| Typesense rejects documents                                  | the build is **done** with a failed count and up to 20 error lines, and `documents not written` in the log           | fix the data named in the error lines                                                                                                     |
| Too many variant metafield definitions                       | products stop updating, see [Known limit](#known-limit)                                                              | remove filterable variant definitions, or rely on **Reindex**                                                                             |
| `unauthenticated_read_product_listings` not granted          | products build without a best-selling rank, and the best-selling refresh fails                                       | approve the scope                                                                                                                         |
| `read_content` not granted                                   | blog post and page builds fail                                                                                       | approve the scope, restart and **Reindex**                                                                                                |
| The first build failed                                       | the index stays **Not built** until an hourly check builds it                                                        | fix what the build's error names, then wait for the next hour or choose **Reindex**. For a missing scope, do what its row above says      |
| The process was killed during a build                        | the build is **failed** with `process restarted` at the next start                                                   | nothing for a first build or a drift rebuild, which the next start runs again. Choose **Reindex** again for one you started               |
| The app was installed again while its data was being removed | `startup steps not started` in the log, then every index **Not built**, and the theme's own search on the storefront | reload the app's page to build everything at once, or wait for the next hourly check                                                      |
| `<namespace>_meta` was deleted                               | build history and bookmarks are gone, and a new search key is minted                                                 | choose **Reindex all**. The tool recreates `<namespace>_meta`, and the rebuilds write the schema records the drift check compares against |
| The client secret was rotated                                | Shopify requests fail with an authentication error                                                                   | set the new secret and run the container again, as [The container](#the-container) shows                                                  |

### Rotate the search key

Storefront search fails from step 2 until the restart in step 3, so run them back to back. Pages that shoppers already have open keep the old key, and their searches fail until they load again.

1. List the cluster's keys with `GET /keys` and the admin key, and note the id of the key described `typesense-shopify:<namespace>:search`.
2. Delete it with `DELETE /keys/<id>`.
3. Run `docker restart typesense-shopify`. The tool mints a new search key and publishes a new scoped key to the storefront. `GET /keys` lists one key with that description again, under a new id.

### Rotate the admin key

1. Create a new admin key as [Deployment](#deployment) step 2 shows.
2. Run the container again with the new key in `TYPESENSE_ADMIN_API_KEY`, as [The container](#the-container) shows. The status page shows no **Configuration problems**.
3. With the bootstrap key, find the old key's id in `GET /keys` by its `value_prefix`, the first four characters of the old key, and delete it with `DELETE /keys/<id>`. `GET /keys` no longer lists it.

### Switch the cluster or the namespace

1. Create an admin key for the new namespace, on the new cluster or the same one, as [Deployment](#deployment) step 2 shows. Keep the old admin key until step 5.
2. In the config file, change `typesense.nodes` and `typesense.nearest_node`, and the `storefront` nodes if you set them, or change `namespace`.
3. Run the container again with the new key in `TYPESENSE_ADMIN_API_KEY`, as [The container](#the-container) shows. The tool finds every index missing and builds each one, mints a search key and publishes the new config. Until the products build is done, storefront searches fail and shoppers see the theme's results. The status page then shows each build **done**.
4. The new indexes list none of your synonym or curation sets, and step 5 deletes the old collections that list yours. On a new cluster, create your sets there first. Read `synonym_sets` and `curation_sets` from each old index with the old admin key, such as `GET /collections/<old namespace>_products`. List the same sets on each new index as [List a set on an index](#list-a-set-on-an-index) shows. Create your presets again as `<new namespace>_autocomplete`, `<new namespace>_search` and `<new namespace>_collection_page`, on the cluster the tool now uses.
5. With the old admin key, on the old cluster or under the old namespace, delete the aliases and collections whose names start with `<old namespace>_` and the key described `typesense-shopify:<old namespace>:search`. The tool leaves them in place. Then delete the old admin key.

Turning `settings.indexing.collections`, `settings.indexing.articles` or `settings.indexing.pages` off also leaves that index on the cluster, and the storefront's key can still search it. Delete its alias and collections by hand.

### Uninstall and remove the data

The tool deletes the store's data only while it runs, so keep the container running until the log shows the clean-up.

1. Uninstall the app in the store's admin. With `cleanup_on_uninstall` on, the default, the tool deletes every alias and collection whose name starts with `<namespace>_`, `<namespace>_removed` included, the curation set `<namespace>_boosts` and the search key, as soon as Shopify delivers `app/uninstalled`. With it off, Shopify sends `shop/redact` 48 hours later, and the tool deletes the same then. Neither delivery deletes anything while the Admin API still answers, as it does once the app is installed again. One that arrives after a reinstall leaves the store's search as it is. When the Admin API cannot be reached, is throttled or answers with a server error, the tool keeps the data and fails the delivery, and Shopify sends it again over the next 4 hours. If none of them removes the data, delete it by hand, as the paragraph below describes.
2. With `LOG_LEVEL` at `info` or `debug`, wait until the log shows `store data removed`. At `warn` or `error` that line is not written, so wait until `GET /aliases` and `GET /collections` with the bootstrap key list nothing whose name starts with `<namespace>_`, `GET /curation_sets/<namespace>_boosts` answers 404, and `GET /keys` lists no key described `typesense-shopify:<namespace>:search`. If `store data partly removed` keeps appearing, delete what is left by hand, as the paragraph below describes.
3. Stop and remove the container.
4. Delete the admin key with the bootstrap key. The tool never deletes it. `GET /keys` with the bootstrap key no longer lists it.

An uninstall leaves the app embed and the blocks in the theme, and a reinstall uses them again.

To remove the data without waiting for `shop/redact`, or while the app stays installed, stop the container first, then delete the same aliases, collections, curation set and key by hand. A later install or start builds everything again.

## What it creates in Typesense

| Name                                                                                           | What it is                                                                                                    |
| ---------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `<namespace>_products`, `<namespace>_collections`, `<namespace>_articles`, `<namespace>_pages` | the aliases the storefront searches                                                                           |
| `<alias>__<build id>`                                                                          | the collection a build writes, where the build id is its start time in milliseconds                           |
| `<namespace>_meta`                                                                             | the tool's records. Do not edit it                                                                            |
| `<namespace>_removed`                                                                          | the [removed products](#webhooks-and-reconciles) record, rewritten by each products rebuild. Do not edit it   |
| `<namespace>_boosts`                                                                           | the curation set of [Product boosts](#product-boosts), written again by each products rebuild. Do not edit it |
| the key described `typesense-shopify:<namespace>:search`                                       | the parent of the storefront's scoped key                                                                     |

The product collection holds one document per indexed variant. `id` is the variant's numeric Shopify id and `product_id` the product's, both as strings. Prices are numbers in the store's currency. The field families a developer filters on are:

- text: `title`, `variant_title`, `handle`, `vendor`, `product_type`, `tags`, `sku`, `barcode` and `body_html_safe`, the description without markup
- price: `price`, `compare_at_price`, `variants_min_price` and `variants_max_price`
- options: `option1` to `option3`, `options.<name>` and `option_names`
- stock: `inventory_available`, `product_available` and `inventory_policy`
- order: `best_selling_rank`, `collection_positions.<collection id>`, `created_at`, `product_created_at` and `published_at`
- collections and category: `collections`, `collection_ids` and `category.lvl0` to `category.lvl6`
- named tags: `named_tags.<name>`, `named_numbers.<name>` and `named_booleans.<name>`
- metafields: each product and variant metafield definition Search & Discovery can filter on, named after its filter parameter, such as `p.m.custom.material` for `filter.p.m.custom.material`

A metaobject reference stores the metaobject's id, name and swatch, and a category metafield such as Color stores the taxonomy values Search & Discovery groups it by, per variant. Adding, removing or retyping a filterable definition rebuilds products. Renaming one, or switching it between a single value and a list, does not. [`server/sync/schema/products.ts`](server/sync/schema/products.ts) and [`server/sync/schema/content.ts`](server/sync/schema/content.ts) hold the full field lists.

## Upgrading

Run the new version of the tool before you release the new storefront. A new storefront can filter and sort on fields that only a rebuilt index has, and `pnpm deploy` releases it together with the app's scopes and webhooks.

1. In your clone, run `git fetch --tags`, check out the new release's tag, run `pnpm install` and build the image as [The container](#the-container) shows. If you changed files in your clone, such as a locale file, commit them on a branch and merge the tag into it instead. `docker images` lists the new build.
2. If the release adds actions to the definition in [The Typesense key](#the-typesense-key), create an admin key from the new definition as [Deployment](#deployment) step 2 shows, and use it in `TYPESENSE_ADMIN_API_KEY` in step 3. With the old key, what the tool does with those actions fails, such as the build of an index that lists a synonym or curation set. A key without `curation_sets/items:get` fails every products build.
3. Stop and remove the old container with `docker stop` and `docker rm`, then start the new one with the same config file and environment, apart from a new admin key from step 2. Two containers at once cancel each other's bulk exports and drop each other's new collections. The new container publishes its storefront config at start. If the release changes that config's version, shoppers get the theme's own search from this step until step 5 releases the new storefront. Once the new container runs, the status page names any action its key lacks under **Configuration problems**. If you made a key in step 2, delete the old one as [Rotate the admin key](#rotate-the-admin-key) step 3 shows.
4. Wait for the rebuilds. At start, the tool compares each index with what this version needs and rebuilds the ones that differ, and search stays on the old index until the new one is ready. On the status page, a rebuilt index shows a running build and then **done** with a new time. A products rebuild also writes `<namespace>_removed` again from the export.

   If Products or Collections stays **failed** after its retries, read its error lines. When they name a scope that the release adds, go on, because step 6 grants it and step 7 rebuilds. From step 5 until that rebuild, the new storefront can show the theme's own results. Fix any other failure before going on, because a new storefront can fail against the old index.

5. Bring the template's scopes and webhooks over to [your app config](#the-app-config) and run `pnpm deploy`. The app's **Versions** page in the Dev Dashboard shows the new version as active.
6. If the release adds scopes, open the app in the store's admin and approve them. The app's status page opens.
7. After approving new scopes, run `docker restart typesense-shopify` and choose **Reindex all** on the status page. The builds in step 4 ran without those scopes, and granting a scope rebuilds nothing. Each build then shows **done** with a new time.

## Contributing

[CONTRIBUTING.md](CONTRIBUTING.md) covers local development, the scripts, the tests, the dev store and the code conventions. To try the tool on a dev store, follow its [Development](CONTRIBUTING.md#development) section. Report bugs and ask questions in [GitHub issues](https://github.com/typesense/typesense-shopify-app/issues).

## License

[ISC](LICENSE)
