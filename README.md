# Typesense and Shopify Integration

This project integrates Shopify with Typesense to synchronize product data and enable fast, relevant search functionality.

## Features

- Real-time synchronization of Shopify products to Typesense
- Webhook-based handling of product creation, updates, and deletions
- Initial bulk synchronization of existing products
- Automatic token refresh for Shopify API authentication
- Webhook signature verification for security
- Configuration via environment variables

## Prerequisites

- Node.js (v20 or higher)
- A Shopify store
- A Shopify private app with API access
- A Typesense server instance

## Setup Instructions

1. **Clone the Repository**
   ```bash
   git clone https://github.com/typesense/typesense-shopify-app.git
   cd typesense-shopify-app
   ```

2. **Install Dependencies**
   ```bash
   npm install
   ```

3. **Configure Environment Variables**

   Create a `.env` file in the root directory and add the following variables:
   ```env
   SHOPIFY_CLIENT_ID=<your-shopify-client-id>
   SHOPIFY_CLIENT_SECRET=<your-shopify-client-secret>
   SHOPIFY_SHOP_NAME=<your-shop-name>
   SHOPIFY_HOST_NAME=<your-shopify-host-name>
   TYPESENSE_HOST=<your-typesense-host>
   TYPESENSE_PORT=<your-typesense-port>
   TYPESENSE_PROTOCOL=<your-typesense-protocol> (http or https)
   TYPESENSE_API_KEY=<your-typesense-api-key>
   HOST_URL=<your-host-url>
   PORT=3000
   ```

4. **Run the Application**
   ```bash
   # Production
   npm start

   # Development (with auto-reload)
   npm run dev
   ```

## API Endpoints

| Method | Endpoint | Description |
|--------|----------|-------------|
| GET | `/` | Health check and token status |
| POST | `/sync/products` | Sync all products from Shopify |
| POST | `/initialize` | Re-initialize Typesense collections |
| POST | `/token/refresh` | Manually refresh access token |
| POST | `/webhooks/register` | Manually register webhooks |
| POST | `/webhooks/shopify` | Webhook endpoint for Shopify events |

## Usage

Once the application is running, it will automatically:

1. Obtain an access token from Shopify
2. Initialize Typesense collections
3. Sync all existing products from Shopify to Typesense
4. Register webhooks for real-time updates

Any changes made to products in Shopify will be reflected in Typesense in real-time via webhooks.

## Shopify InstantSearch.js Integration
To update your Shopify theme to use Typesense with InstantSearch.js, follow these steps:
1. **Click Themes in your Shopify admin.**

   ![Shopify Sidebar](images/sidebar.png)

2. **Click three dots next to your current theme and select Edit code.**

   ![Edit Code](images/edit_code.png)

3. **Create a new snippet named `typesense-search.liquid` in the Sections folder.**
4. **Copy the content of `components/typesense-search.liquid` into the new snippet.**
5. **Update the environment variables in the snippet as needed.**
6. **Edit the `search.json` file in the `templates` folder to include the new snippet:**
   ```json
   {
       "sections": {
           "main": {
               "type": "typesense-search",
               "settings": {}
           }
       },
       "order": [
           "main"
       ]
   }
   ```
7. **Add the following to `theme.liquid` in the layout folder before the closing `</head>` tag:**
   ```html
    <!-- InstantSearch -->
    <script src="https://cdn.jsdelivr.net/npm/instantsearch.js@4"></script>

    <!-- Typesense Adapter -->
    <script src="https://cdn.jsdelivr.net/npm/typesense-instantsearch-adapter@2/dist/typesense-instantsearch-adapter.min.js"></script>

    <!-- InstantSearch CSS -->
    <link
      rel="stylesheet"
      href="https://cdn.jsdelivr.net/npm/instantsearch.css@7/themes/satellite-min.css"
    />
   ```
8. **Copy the CSS styles from `components/typesense.css` into your theme's `base.css` file or design on your own.**
9. **Save all changes and go to your store's search page (`/search` path of your store) to see the Typesense-powered search in action.**