const express = require('express');
const { getTokenStatus, forceRefreshToken } = require('../services/auth');
const { initializeCollections, syncProducts, upsertProduct, deleteProduct } = require('../services/products');
const { registerWebhooks } = require('../services/webhooks');
const { adminAuthMiddleware } = require('../middleware/adminAuth');
const { webhookAuthMiddleware } = require('../middleware/webhookAuth');

const router = express.Router();

// Health check / info endpoint
router.get('/', (req, res) => {
  res.json({
    message: 'Shopify Typesense App',
    endpoints: {
      'POST /sync/products': 'Sync all products',
      'POST /initialize': 'Re-initialize Typesense collections',
      'POST /token/refresh': 'Manually refresh access token',
      'POST /webhooks/register': 'Manually register webhooks'
    }
  });
});

// Token refresh endpoint
router.post('/token/refresh', adminAuthMiddleware, async (req, res) => {
  try {
    await forceRefreshToken();
    const status = getTokenStatus();
    res.json({
      success: true,
      message: 'Token refreshed',
      expiresAt: status.expiresAt,
      expiresIn: status.expiresIn
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Initialize Typesense collections
router.post('/initialize', adminAuthMiddleware, async (req, res) => {
  try {
    await initializeCollections();
    res.json({ success: true, message: 'Collections initialized' });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Sync all products
router.post('/sync/products', adminAuthMiddleware, async (req, res) => {
  try {
    const result = await syncProducts();
    res.json({ success: true, ...result });
  } catch (error) {
    console.error('Product sync error:', error);
    res.status(500).json({ error: error.message });
  }
});

// Register webhooks
router.post('/webhooks/register', adminAuthMiddleware, async (req, res) => {
  try {
    const result = await registerWebhooks();
    res.json(result);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Shopify webhook handler
router.post('/webhooks/shopify', webhookAuthMiddleware, async (req, res) => {
  const topic = req.webhookTopic;
  const product = req.parsedBody;
  
  console.log(`Webhook received: ${topic} from ${req.webhookDomain}`);
  
  try {
    if (topic === 'products/create' || topic === 'products/update') {
      if (!product || !product.id) {
        console.error('Invalid product data received');
        return res.status(400).json({ error: 'Invalid product data' });
      }
      
      await upsertProduct(product);
      console.log(`Product ${topic === 'products/create' ? 'created' : 'updated'}: ${product.id}`);
    } else if (topic === 'products/delete') {
      if (!product || !product.id) {
        console.error('Invalid delete payload received');
        return res.status(400).json({ error: 'Invalid product data' });
      }

      await deleteProduct(product.id);
      console.log(`Product deleted: ${product.id}`);
    }
    
    res.status(200).send('OK');
  } catch (error) {
    console.error('Webhook error:', error);
    res.status(500).json({ error: error.message });
  }
});

module.exports = router;
