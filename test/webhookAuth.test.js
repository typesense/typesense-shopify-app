const test = require('node:test');
const assert = require('node:assert/strict');
const proxyquire = require('proxyquire').noCallThru().noPreserveCache();

function createResponseRecorder() {
  return {
    statusCode: 200,
    body: undefined,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    }
  };
}

test('webhookAuthMiddleware attaches validated webhook metadata and parsed JSON body', async () => {
  const { webhookAuthMiddleware } = proxyquire('../src/middleware/webhookAuth', {
    '../config/shopify': {
      webhooks: {
        validate: async () => ({
          valid: true,
          topic: 'products/update',
          domain: 'example.myshopify.com'
        })
      }
    }
  });

  const req = { body: '{"id":42,"title":"Studio Headset Pro"}' };
  const res = createResponseRecorder();
  let nextCalled = false;

  await webhookAuthMiddleware(req, res, () => {
    nextCalled = true;
  });

  assert.equal(nextCalled, true);
  assert.equal(req.webhookTopic, 'products/update');
  assert.equal(req.webhookDomain, 'example.myshopify.com');
  assert.deepEqual(req.parsedBody, { id: 42, title: 'Studio Headset Pro' });
});

test('webhookAuthMiddleware rejects invalid signatures', async () => {
  const { webhookAuthMiddleware } = proxyquire('../src/middleware/webhookAuth', {
    '../config/shopify': {
      webhooks: {
        validate: async () => ({
          valid: false
        })
      }
    }
  });

  const req = { body: '{"id":42}' };
  const res = createResponseRecorder();

  await webhookAuthMiddleware(req, res, () => {});

  assert.equal(res.statusCode, 400);
  assert.deepEqual(res.body, { error: 'Invalid webhook signature' });
});

test('webhookAuthMiddleware rejects invalid JSON bodies after successful validation', async () => {
  const { webhookAuthMiddleware } = proxyquire('../src/middleware/webhookAuth', {
    '../config/shopify': {
      webhooks: {
        validate: async () => ({
          valid: true,
          topic: 'products/create',
          domain: 'example.myshopify.com'
        })
      }
    }
  });

  const req = { body: '{not-json}' };
  const res = createResponseRecorder();

  await webhookAuthMiddleware(req, res, () => {});

  assert.equal(res.statusCode, 400);
  assert.deepEqual(res.body, { error: 'Invalid JSON body' });
});
