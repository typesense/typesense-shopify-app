const { shopifyApi, ApiVersion } = require('@shopify/shopify-api');
const { restResources } = require('@shopify/shopify-api/rest/admin/2026-01');
require('@shopify/shopify-api/adapters/node');0

const shopify = shopifyApi({
  apiKey: process.env.SHOPIFY_CLIENT_ID,
  apiSecretKey: process.env.SHOPIFY_CLIENT_SECRET,
  scopes: ['read_products', 'write_products'],
  hostName: process.env.SHOPIFY_HOST_NAME,
  apiVersion: ApiVersion.January26,
  isEmbeddedApp: false,
  restResources,
});

module.exports = shopify;
