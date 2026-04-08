const shopify = require('../config/shopify');

function normalizeWebhookTopic(topic) {
  return String(topic || '').trim().replace(/\//g, '_').toUpperCase();
}

/**
 * Express middleware to verify Shopify webhook signatures using the official Shopify API
 * Details: https://shopify.dev/docs/apps/build/webhooks/subscribe/https
 */
async function webhookAuthMiddleware(req, res, next) {
  try {
    const { valid, topic, domain } = await shopify.webhooks.validate({
      rawBody: req.body,
      rawRequest: req,
      rawResponse: res,
    });

    if (!valid) {
      console.error('Webhook signature verification failed');
      return res.status(400).json({ error: 'Invalid webhook signature' });
    }

    // Attach validated data to request
    req.webhookTopic = normalizeWebhookTopic(topic);
    req.webhookDomain = domain;

    // Parse the body and attach to request
    try {
      req.parsedBody = JSON.parse(req.body);
    } catch (error) {
      console.error('Failed to parse webhook body:', error.message);
      return res.status(400).json({ error: 'Invalid JSON body' });
    }

    next();
  } catch (error) {
    console.error('Webhook validation error:', error.message);
    return res.status(500).json({ error: 'Webhook validation failed' });
  }
}

module.exports = {
  webhookAuthMiddleware
};
