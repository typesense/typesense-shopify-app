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
    const existingByTopic = new Map(
      existingWebhooks.body.webhooks.map((webhook) => [webhook.topic, webhook])
    );

    for (const webhook of webhooks) {
      const existingWebhook = existingByTopic.get(webhook.topic);

      if (existingWebhook && existingWebhook.address === webhook.address) {
        console.log(`Webhook already exists: ${webhook.topic}`);
        continue;
      }

      if (existingWebhook) {
        await client.put({
          path: `webhooks/${existingWebhook.id}`,
          data: { webhook }
        });
        console.log(`Updated: ${webhook.topic}`);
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
