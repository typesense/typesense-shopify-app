const shopify = require('../config/shopify');
const { createSession } = require('./auth');

/**
 * Register webhooks for product events
 * @returns {Promise<{success: boolean, message: string}>}
 */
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

module.exports = {
  registerWebhooks
};
