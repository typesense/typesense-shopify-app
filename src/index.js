require('dotenv').config();

const app = require('./app');
const { getAccessToken, startAutoRefresh } = require('./services/auth');
const { initializeCollections, syncProducts } = require('./services/products');
const { registerWebhooks } = require('./services/webhooks');

/**
 * Startup initialization sequence
 */
async function startupInitialization() {
  console.log('\nStarting initialization sequence...\n');
  
  try {
    // Get initial token
    console.log('Obtaining access token...');
    await getAccessToken();

    // Initialize collections
    console.log('Initializing Typesense collections...');
    await initializeCollections();

    // Sync products
    console.log('Syncing products from Shopify...');
    const syncResult = await syncProducts();
    console.log(`Synced: ${syncResult.synced}, Total: ${syncResult.total}`);

    // Register webhooks
    console.log('Registering webhooks...');
    await registerWebhooks();
    
    console.log('\nInitialization complete!\n');
  } catch (error) {
    console.error('\nStartup initialization failed:', error.message);
    process.exit(1);
  }
}

const PORT = process.env.PORT || 3000;

app.listen(PORT, async () => {
  console.log(`\nServer running on port ${PORT}`);
  
  // Start auto-refresh for token
  startAutoRefresh();
  // Run initialization
  await startupInitialization();
});
