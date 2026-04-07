const test = require('node:test');
const assert = require('node:assert/strict');
const proxyquire = require('proxyquire').noCallThru().noPreserveCache();

test('registerWebhooks creates missing webhooks and updates stale addresses', async () => {
  const postCalls = [];
  const putCalls = [];
  process.env.HOST_URL = 'https://new.example.com';

  const restFactory = function Rest() {
    return {
      get: async () => ({
        body: {
          webhooks: [
            { id: 1, topic: 'products/create', address: 'https://old.example.com/webhooks/shopify' },
            { id: 2, topic: 'products/update', address: 'https://new.example.com/webhooks/shopify' }
          ]
        }
      }),
      post: async (payload) => {
        postCalls.push(payload);
      },
      put: async (payload) => {
        putCalls.push(payload);
      }
    };
  };

  const { registerWebhooks } = proxyquire('../src/services/webhooks', {
    '../config/shopify': {
      clients: {
        Rest: restFactory
      }
    },
    './auth': {
      createSession: async () => ({ shop: 'example.myshopify.com', accessToken: 'token' })
    }
  });

  const result = await registerWebhooks();

  assert.deepEqual(result, { success: true, message: 'Webhooks registered' });
  assert.deepEqual(putCalls, [
    {
      path: 'webhooks/1',
      data: {
        webhook: {
          topic: 'products/create',
          address: 'https://new.example.com/webhooks/shopify'
        }
      }
    }
  ]);
  assert.deepEqual(postCalls, [
    {
      path: 'webhooks',
      data: {
        webhook: {
          topic: 'products/delete',
          address: 'https://new.example.com/webhooks/shopify'
        }
      }
    }
  ]);
});
