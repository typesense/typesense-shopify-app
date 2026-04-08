# Typesense Shopify Integration

Real-time product synchronization between Shopify and Typesense, with an example pre-built search theme based on Dawn.

## Search UI Preview

### Header Search Bar + Autocomplete

<img src="images/search-bar.png" alt="Typesense header search autocomplete preview" width="800">

### Search Results Page

<img src="images/search-results-page.png" alt="Typesense search results page preview" width="800">

## What's Included

- **Sync App** (`src/`): Node.js backend that keeps your Typesense index in sync with Shopify products via webhooks
- **Search Theme** (`theme/typesense-dawn-theme.zip`): An example ready-to-use Shopify theme (based on Dawn) with Typesense-powered search, including autocomplete and a full search results page with filters

## Features

- Real-time synchronization of Shopify products to Typesense
- Webhook-based handling of product creation, updates, and deletions
- Initial bulk synchronization of existing products
- Automatic token refresh for Shopify API authentication
- Webhook signature verification for security
- Configuration via environment variables

## Prerequisites

- Node.js v20+
- A Shopify store with API access
- A Typesense Cloud cluster (or self-hosted Typesense server)

---

## Quick Start

### 1. Set Up the Sync App

```bash
git clone https://github.com/typesense/typesense-shopify-app.git
cd typesense-shopify-app
npm install
```

Create a Shopify app and copy the credentials this project expects:

1. Open the [Shopify Dev Dashboard](https://dev.shopify.com/) and create an app from **Apps** -> **Create app** -> **Start from Dev Dashboard**.
2. In the app's **Versions** tab, create a version, keep the default app URL if you don't have one yet, choose a Webhooks API version, and add at least the `read_products` and `write_products` Admin API scopes used by this app. Then release the version.
3. In the app's **Home** tab, click **Install app** and install it on the Shopify store you want to sync.
4. In the app's **Settings** tab, copy the **Client ID** and **Client secret**. Use those values for `SHOPIFY_CLIENT_ID` and `SHOPIFY_CLIENT_SECRET` in your `.env` file.
5. Set `SHOPIFY_STORE_URL` to the store's `.myshopify.com` domain, for example `example-store.myshopify.com`.


Create a `.env` file:

```env
SHOPIFY_CLIENT_ID=<your-shopify-client-id>
SHOPIFY_CLIENT_SECRET=<your-shopify-client-secret>
SHOPIFY_STORE_URL=<your-shop>.myshopify.com
TYPESENSE_HOST=<your-typesense-cluster>
TYPESENSE_PORT=443
TYPESENSE_PROTOCOL=https
TYPESENSE_API_KEY=<your-typesense-admin-api-key>
ADMIN_API_KEY=<shared-secret-for-admin-endpoints>
HOST_URL=<your-public-url-for-webhooks>
PORT=3000
```

> **Note:** `TYPESENSE_API_KEY` here is your **admin** API key (used server-side for indexing). The theme uses a separate **search-only** key.

> **Note:** Shopify access tokens issued from these client credentials expire after 24 hours. This app caches the token and refreshes it automatically.

Start the app:

```bash
npm start        # production
npm run dev      # development (auto-reload)
```

On startup the app will:
1. Authenticate with Shopify
2. Create the Typesense `products` collection
3. Bulk-sync all existing products
4. Register webhooks for real-time updates

### 2. Install the Search Theme

1. Unzip `theme/typesense-dawn-theme.zip`
2. In your Shopify admin, go to **Themes**, 
Click **Import theme** and  **Upload zip file** and upload the zip

![Import theme](images/import.png)

3. Once uploaded, click **Customize** on the new theme
4. Go to **Theme settings** (bottom-left gear icon) and fill in details under **Typesense** section.

![Typesense details](images/typesense.png)

5. Save and publish the theme

### 3. Verify

- Visit `/search` on your store, you should see the Typesense-powered search page with product grid and sidebar filters
- Type in the header search bar, autocomplete results should appear
- Create/edit a product in Shopify, it should appear in search within seconds

## Manual Theme Integration (Existing Theme)

If you'd rather add Typesense search to your existing theme instead of using the bundled theme:

### Add scripts to `layout/theme.liquid`

Add before the closing `</head>` tag:

```html
<script src="https://cdn.jsdelivr.net/npm/instantsearch.js@4"></script>
<script src="https://cdn.jsdelivr.net/npm/typesense-instantsearch-adapter@2/dist/typesense-instantsearch-adapter.min.js"></script>
<link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/instantsearch.css@7/themes/satellite-min.css"/>

<script>
  window.typesenseConfig = {
    apiKey: {{ settings.typesense_api_key | json }},
    host: {{ settings.typesense_host | json }},
    port: {{ settings.typesense_port | default: '443' | json }},
    protocol: {{ settings.typesense_protocol | default: 'https' | json }},
    collection: {{ settings.typesense_collection | default: 'products' | json }}
  };
</script>
```

### Add the search section

1. Copy `sections/typesense-search.liquid` from the theme zip into your theme's `sections/` folder
2. Copy `assets/typesense-search.css`, `assets/typesense-autocomplete.css`, and `assets/typesense-autocomplete.js` into your theme's `assets/` folder
3. Edit `templates/search.json` to use the Typesense section:

```json
{
  "sections": {
    "main": {
      "type": "typesense-search",
      "settings": {}
    }
  },
  "order": ["main"]
}
```

### Add theme settings

Add the following to `config/settings_schema.json` inside the settings array:

```json
{
  "name": "Typesense",
  "settings": [
    {
      "type": "header",
      "content": "Typesense Search Configuration"
    },
    {
      "type": "paragraph",
      "content": "Enter your Typesense search-only API key, host, protocol, and port. Never use an admin API key here."
    },
    {
      "type": "text",
      "id": "typesense_api_key",
      "label": "Search-only API Key",
      "info": "Your Typesense search-only API key."
    },
    {
      "type": "text",
      "id": "typesense_host",
      "label": "Host",
      "info": "e.g. xyz.a1.typesense.net"
    },
    {
      "type": "text",
      "id": "typesense_protocol",
      "label": "Protocol",
      "default": "https",
      "info": "Use https for Typesense Cloud or your HTTPS endpoint, or http for a self-hosted instance."
    },
    {
      "type": "text",
      "id": "typesense_port",
      "label": "Port",
      "default": "443",
      "info": "Use 443 for HTTPS or your self-hosted Typesense port, such as 8108."
    },
    {
      "type": "text",
      "id": "typesense_collection",
      "label": "Collection Name",
      "default": "products",
      "info": "The Typesense collection to search."
    }
  ]
}
```

### Update Typesense theme settings
Go to **Typesense** tab under **Theme Settings** for your theme and fill in details for your Typesense instance.

---

## API Endpoints

| Method | Endpoint | Description |
|--------|----------|-------------|
| GET | `/` | Health check and token status |
| POST | `/sync/products` | Bulk sync all products from Shopify |
| POST | `/initialize` | Re-create Typesense collections |
| POST | `/token/refresh` | Manually refresh access token |
| POST | `/webhooks/register` | Manually register webhooks |
| POST | `/webhooks/shopify` | Webhook receiver for Shopify events |

---

## Production Deployment Recommendations

The sync app is stateless, so the simplest production setup is to deploy it as a small Node.js web service and point Shopify webhooks at a stable HTTPS URL.

### Recommended runtime

- Deploy on a managed Node platform such as Render, Fly.io, Railway, or a container service like AWS ECS / Cloud Run
- Run at least one always-on instance so Shopify webhooks are accepted immediately
- Use Node.js 20 to match the local prerequisites and GitHub Actions runtime

### Environment and secrets

- Store all `.env` values as platform-managed secrets, never commit them
- Use a Typesense **admin** key only in the backend service
- Use a separate Typesense **search-only** key in the Shopify theme settings
- Set `ADMIN_API_KEY` and send it as `X-Admin-API-Key` when calling admin endpoints
- Set `HOST_URL` to the final public HTTPS domain for the deployed app before registering webhooks

### Webhook reliability

- Ensure `/webhooks/shopify` is publicly reachable over HTTPS
- Keep request body handling unchanged for that route so Shopify signature validation continues to work
- After each production deploy, run `POST /webhooks/register` once if your webhook URL changed

### Scaling and operations

- Add platform health checks against `GET /`
- Capture stdout/stderr logs so webhook failures and sync errors are visible
- If you run multiple replicas, keep the app stateless and avoid writing local files
- Consider a scheduled call to `POST /sync/products` as a backstop in case Shopify webhook delivery is delayed

### Deployment checklist

1. Provision a public HTTPS service and set the environment variables.
2. Deploy the app and confirm `GET /` returns a healthy JSON response.
3. Trigger `POST /initialize` once for a new Typesense cluster.
4. Trigger `POST /sync/products` for the initial backfill if startup sync is disabled or fails.
5. Trigger `POST /webhooks/register` and verify the registered webhook URL matches `HOST_URL`.
6. Publish the Shopify theme and add the Typesense search-only credentials in theme settings.
