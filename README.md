# Typesense Shopify Integration

Real-time product synchronization between Shopify and Typesense, with a pre-built search theme based on Dawn.

## What's Included

- **Sync App** (`src/`): Node.js backend that keeps your Typesense index in sync with Shopify products via webhooks
- **Search Theme** (`theme/typesense-dawn-theme.zip`): A ready-to-use Shopify theme (based on Dawn) with Typesense-powered search, including autocomplete and a full search results page with filters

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

Create a `.env` file:

```env
SHOPIFY_CLIENT_ID=<your-shopify-client-id>
SHOPIFY_CLIENT_SECRET=<your-shopify-client-secret>
SHOPIFY_STORE_URL=<your-shop>.myshopify.com
TYPESENSE_HOST=<your-typesense-cluster>
TYPESENSE_PORT=443
TYPESENSE_PROTOCOL=https
TYPESENSE_API_KEY=<your-typesense-admin-api-key>
HOST_URL=<your-public-url-for-webhooks>
PORT=3000
```

> **Note:** `TYPESENSE_API_KEY` here is your **admin** API key (used server-side for indexing). The theme uses a separate **search-only** key.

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

---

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
  "name": "Typesense Search",
  "settings": [
    {
      "type": "text",
      "id": "typesense_api_key",
      "label": "Typesense Search API Key",
      "info": "Your search-only API key. Never use your admin key here."
    },
    {
      "type": "text",
      "id": "typesense_host",
      "label": "Typesense Host"
    },
    {
      "type": "text",
      "id": "typesense_collection",
      "label": "Typesense Collection Name",
      "default": "products"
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