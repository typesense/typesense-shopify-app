// package.json dependencies:
// npm install express @shopify/shopify-api typesense dotenv axios

require('dotenv').config();
const express = require('express');
const { shopifyApi, ApiVersion } = require('@shopify/shopify-api');
const { restResources } = require('@shopify/shopify-api/rest/admin/2025-10');
require('@shopify/shopify-api/adapters/node');
const Typesense = require('typesense');
const axios = require('axios');

const app = express();
app.use(express.json());

// Shopify configuration
const shopify = shopifyApi({
  apiKey: process.env.SHOPIFY_CLIENT_ID,
  apiSecretKey: process.env.SHOPIFY_CLIENT_SECRET,
  scopes: ['read_products', 'write_products'],
  hostName: process.env.SHOPIFY_HOST_NAME,
  apiVersion: ApiVersion.October25,
  isEmbeddedApp: false,
  restResources,
});

// Typesense configuration
const typesense = new Typesense.Client({
  nodes: [{
    host: process.env.TYPESENSE_HOST,
    port: process.env.TYPESENSE_PORT || '443',
    protocol: process.env.TYPESENSE_PROTOCOL || 'https'
  }],
  apiKey: process.env.TYPESENSE_API_KEY,
  connectionTimeoutSeconds: 2
});

// Token management
let cachedToken = null;
let tokenExpiry = null;


// Get or refresh access token using client credentials grant
async function getAccessToken() {
  // Return cached token if still valid (with 5 min buffer)
  if (cachedToken && tokenExpiry && Date.now() < tokenExpiry - 300000) {
    return cachedToken;
  }

  try {
    const response = await axios.post(
      `https://${process.env.SHOPIFY_SHOP_NAME}/admin/oauth/access_token`,
      new URLSearchParams({
        grant_type: 'client_credentials',
        client_id: process.env.SHOPIFY_CLIENT_ID,
        client_secret: process.env.SHOPIFY_CLIENT_SECRET
      }),
      {
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded'
        }
      }
    );

    cachedToken = response.data.access_token;
    // Token expires in 24 hours (86400 seconds)
    tokenExpiry = Date.now() + (response.data.expires_in * 1000);
    
    console.log('Access token obtained, expires in:', response.data.expires_in, 'seconds');
    return cachedToken;
  } catch (error) {
    console.error('Failed to get access token:', error.response?.data || error.message);
    throw new Error('Failed to obtain access token');
  }
}

// Create session with current access token
async function createSession() {
  const accessToken = await getAccessToken();
  return {
    shop: process.env.SHOPIFY_SHOP_NAME,
    accessToken: accessToken
  };
}

// Typesense collection schema
const productSchema = {
  name: 'products',
  enable_nested_fields: true,
  fields: [
    { name: 'id', type: 'string' },
    { name: 'title', type: 'string' },
    { name: 'body_html', type: 'string', optional: true },
    { name: 'vendor', type: 'string', facet: true },
    { name: 'product_type', type: 'string', facet: true },
    { name: 'tags', type: 'string[]', facet: true },
    { name: 'variants', type: 'object[]', optional: true },
    { name: 'variants.weight', type: 'float[]', optional: true },
    { name: 'price', type: 'float', optional: true },
    { name: 'created_at', type: 'int64' },
    { name: 'updated_at', type: 'int64' },
    { name: 'image', type: 'string', optional: true }
  ],
  default_sorting_field: 'created_at'
};

// Initialize Typesense collections
async function initializeCollections() {
  if (await typesense.collections('products').retrieve().catch(() => null)) {
    console.log('Skipping initialization: Products collection already exists');
    return;
  }
  await typesense.collections().create(productSchema);
  console.log('Products collection initialized');
}

// Sync products from Shopify to Typesense
async function syncProducts() {
  const session = await createSession();
  let products = [];
  let pageInfo;

  console.log('Starting product sync...');

  do {
    const response = await shopify.rest.Product.all({
      session,
      limit: 250,
      ...pageInfo?.nextPage?.query,
    });

    const batchProducts = response.data || [];
    products = products.concat(batchProducts);
    console.log(`Fetched ${batchProducts.length} products (total: ${products.length})`);
    
    pageInfo = response.pageInfo;
  } while (pageInfo?.nextPage);

  console.log(`Total products fetched: ${products.length}`);

  // Transform and index products
  const documents = products.map(product => ({
    id: product.id.toString(),
    title: product.title,
    body_html: product.body_html || '',
    vendor: product.vendor,
    product_type: product.product_type,
    tags: product.tags ? product.tags.split(',').map(t => t.trim()) : [],
    variants: product.variants,
    price: product.variants && product.variants.length > 0 ? 
           parseFloat(product.variants[0].price) : 0,
    created_at: new Date(product.created_at).getTime(),
    updated_at: new Date(product.updated_at).getTime(),
    image: product.image ? product.image.src : ''
  }));

  // Batch import to Typesense
  try {
    const result = await typesense.collections('products')
      .documents()
      .import(documents, { action: 'upsert' });

    console.log(`Synced ${documents.length} products`);
    return { synced: documents.length, skipped: products.length - newProducts.length, total: products.length };
  } catch (error) {
    console.error('Failed to sync products:', error.message);
    throw new Error('Failed to sync products');
  }
}

// Register webhooks
async function registerWebhooks() {
  try {
    const session = await createSession();
    const client = new shopify.clients.Rest({ session });
    
    const webhooks = [
      { topic: 'products/create', address: process.env.HOST_URL + '/webhooks/shopify' },
      { topic: 'products/update', address: process.env.HOST_URL + '/webhooks/shopify' },
      { topic: 'products/delete', address: process.env.HOST_URL + '/webhooks/shopify' }
    ];

    console.log('Registering webhooks...');

    // First, get existing webhooks to avoid duplicates
    const existingWebhooks = await client.get({ path: 'webhooks' });
    const existingTopics = existingWebhooks.body.webhooks.map(w => w.topic);

    for (const webhook of webhooks) {
      if (existingTopics.includes(webhook.topic)) {
        console.log(`Webhook already exists: ${webhook.topic}`);
        continue;
      }
      
      await client.post({
        path: 'webhooks',
        data: { webhook }
      });
      console.log(`Registered: ${webhook.topic}`);
    }
    
    console.log('Webhooks registration complete');
    return { success: true, message: 'Webhooks registered' };
  } catch (error) {
    console.error('Webhook registration error:', error.response?.data || error.message);
    throw error;
  }
}

// Routes
app.get('/', (req, res) => {
  res.json({
    message: 'Shopify to Typesense Sync API (Products Only)',
    authentication: 'Using Client Credentials Grant (OAuth 2.0)',
    tokenStatus: {
      cached: !!cachedToken,
      expiresAt: tokenExpiry ? new Date(tokenExpiry).toISOString() : null
    },
    endpoints: {
      'POST /sync/products': 'Sync all products',
      'POST /initialize': 'Re-initialize Typesense collections',
      'POST /token/refresh': 'Manually refresh access token',
      'POST /webhooks/register': 'Manually register webhooks'
    }
  });
});

app.post('/token/refresh', async (req, res) => {
  try {
    // Force refresh by clearing cache
    cachedToken = null;
    tokenExpiry = null;
    
    const token = await getAccessToken();
    res.json({
      success: true,
      message: 'Token refreshed',
      expiresAt: new Date(tokenExpiry).toISOString(),
      expiresIn: Math.floor((tokenExpiry - Date.now()) / 1000)
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.post('/initialize', async (req, res) => {
  try {
    await initializeCollections();
    res.json({ success: true, message: 'Collections initialized' });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.post('/sync/products', async (req, res) => {
  try {
    const result = await syncProducts();
    res.json({ success: true, ...result });
  } catch (error) {
    console.error('Product sync error:', JSON.stringify(error));
    res.status(500).json({ error: error.message });
  }
});

app.post('/webhooks/register', async (req, res) => {
  try {
    const result = await registerWebhooks();
    res.json(result);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Webhook endpoint for real-time sync
app.post('/webhooks/shopify', async (req, res) => {
  const topic = req.body.topic || req.headers['x-shopify-topic'];
  const shop = process.env.SHOPIFY_SHOP_NAME;
  
  console.log(`Webhook received: ${topic} from ${shop}`);
  
  try {
    // Handle different webhook topics
    if (topic === 'products/create' || topic === 'products/update') {
      const product = req.body;
      const productId = product.id.toString();
      
      const doc = {
        id: productId,
        title: product.title,
        body_html: product.body_html || '',
        vendor: product.vendor,
        product_type: product.product_type,
        tags: product.tags ? product.tags.split(',').map(t => t.trim()) : [],
        // Handle edge case where inventory_item_id or product_id might be integer
        variants: product.variants.map(variant => ({
          ...variant,
          id: variant.id ? variant.id.toString() : null,
          inventory_item_id: variant.inventory_item_id ? variant.inventory_item_id.toString() : null,
          product_id: variant.product_id ? variant.product_id.toString() : null
        })),
        price: product.variants && product.variants.length > 0 ? 
               parseFloat(product.variants[0].price) : 0,
        created_at: new Date(product.created_at).getTime(),
        updated_at: new Date(product.updated_at).getTime(),
        image: product.image ? product.image.src : ''
      };
      
      await typesense.collections('products').documents().upsert(doc);
      console.log(`Product ${topic === 'products/create' ? 'created' : 'updated'}: ${productId}`);
    } else if (topic === 'products/delete') {
      const productId = req.body.id.toString();
      await typesense.collections('products')
        .documents(productId)
        .delete();
      console.log(`Product deleted: ${productId}`);
    }
    
    res.status(200).send('OK');
  } catch (error) {
    console.error('Webhook error:', JSON.stringify(error));
    console.error('Webhook error details:', error);
    res.status(500).json({ error: error.message });
  }
});

// Auto-refresh token every 23 hours
setInterval(async () => {
  try {
    console.log('Auto-refreshing access token...');
    cachedToken = null;
    tokenExpiry = null;
    await getAccessToken();
  } catch (error) {
    console.error('Failed to auto-refresh token:', error.message);
  }
}, 23 * 60 * 60 * 1000); // 23 hours

// Startup initialization
async function startupInitialization() {
  console.log('\nStarting initialization sequence...\n');
  
  try {
    // Step 1: Get initial token
    console.log('Obtaining access token...');
    await getAccessToken();
    
    // Step 2: Initialize collections
    console.log('Initializing Typesense collections...');
    await initializeCollections();
    
    // Step 3: Sync products
    console.log('Syncing products from Shopify...');
    const syncResult = await syncProducts();
    console.log(`Synced: ${syncResult.synced}, Skipped: ${syncResult.skipped}, Total: ${syncResult.total}`);
    
    // Step 4: Register webhooks
    console.log('Registering webhooks...');
    await registerWebhooks();

  } catch (error) {
    console.error('\nStartup initialization failed:', error.message);
    process.exit(1);
  }
}

const PORT = process.env.PORT || 3000;
app.listen(PORT, async () => {
  console.log(`\nServer running on port ${PORT}`);
  
  // Run startup initialization
  await startupInitialization();
});

module.exports = app;