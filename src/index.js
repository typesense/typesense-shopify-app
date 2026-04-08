require('dotenv').config();

const app = require('./app');
const { getAccessToken, startAutoRefresh } = require('./services/auth');
const { initializeCollections, syncProducts } = require('./services/products');
const { registerWebhooks } = require('./services/webhooks');
const STARTUP_RETRY_MS = parseInt(process.env.STARTUP_RETRY_MS || '60000', 10);
let autoRefreshInterval = null;
let startupRetryTimeout = null;
let shuttingDown = false;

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
    return true;
  } catch (error) {
    console.error('\nStartup initialization failed:', error.message);

    if (!shuttingDown && !startupRetryTimeout) {
      console.log(`Retrying startup initialization in ${STARTUP_RETRY_MS}ms...`);
      startupRetryTimeout = setTimeout(() => {
        startupRetryTimeout = null;
        void startupInitialization();
      }, STARTUP_RETRY_MS);
    }

    return false;
  }
}

const PORT = process.env.PORT || 3000;

const server = app.listen(PORT, async () => {
  console.log(`\nServer running on port ${PORT}`);
  
  // Start auto-refresh for token
  autoRefreshInterval = startAutoRefresh();
  // Run initialization
  await startupInitialization();
});

function shutdown(signal) {
  if (shuttingDown) {
    return;
  }

  shuttingDown = true;
  console.log(`\nReceived ${signal}. Shutting down...`);

  if (startupRetryTimeout) {
    clearTimeout(startupRetryTimeout);
    startupRetryTimeout = null;
  }

  if (autoRefreshInterval) {
    clearInterval(autoRefreshInterval);
    autoRefreshInterval = null;
  }

  server.close(() => {
    process.exit(0);
  });
}

process.once('SIGINT', () => shutdown('SIGINT'));
process.once('SIGTERM', () => shutdown('SIGTERM'));
