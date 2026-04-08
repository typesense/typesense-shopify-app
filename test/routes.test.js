const test = require('node:test');
const assert = require('node:assert/strict');
const proxyquire = require('proxyquire').noCallThru().noPreserveCache();

function createResponseRecorder() {
  return {
    statusCode: 200,
    body: undefined,
    text: undefined,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
    send(payload) {
      this.text = payload;
      return this;
    }
  };
}

async function invokeRoute(router, method, path, req = {}) {
  const layer = router.stack.find(
    (entry) => entry.route && entry.route.path === path && entry.route.methods[method]
  );

  assert.ok(layer, `Expected route ${method.toUpperCase()} ${path} to exist`);

  const request = {
    method: method.toUpperCase(),
    path,
    body: {},
    ...req
  };
  const response = createResponseRecorder();
  let index = 0;

  async function next() {
    const handler = layer.route.stack[index++];
    if (!handler) {
      return;
    }

    await handler.handle(request, response, next);
  }

  await next();

  return { req: request, res: response };
}

function buildRouter(overrides = {}) {
  const upsertCalls = [];
  const deleteCalls = [];

  const router = proxyquire('../src/routes/index.js', {
    '../services/auth': {
      getTokenStatus: overrides.getTokenStatus || (() => ({ cached: false, expiresAt: null, expiresIn: null })),
      forceRefreshToken: overrides.forceRefreshToken || (async () => {})
    },
    '../services/products': {
      initializeCollections: overrides.initializeCollections || (async () => {}),
      syncProducts: overrides.syncProducts || (async () => ({ synced: 0, total: 0 })),
      upsertProduct: overrides.upsertProduct || (async (product) => upsertCalls.push(product)),
      deleteProduct: overrides.deleteProduct || (async (id) => deleteCalls.push(id))
    },
    '../services/webhooks': {
      registerWebhooks: overrides.registerWebhooks || (async () => ({ success: true, message: 'Webhooks registered' }))
    },
    '../middleware/adminAuth': {
      adminAuthMiddleware(req, res, next) {
        if (overrides.adminAuthError) {
          return res.status(overrides.adminAuthError.status).json({ error: overrides.adminAuthError.message });
        }

        next();
      }
    },
    '../middleware/webhookAuth': {
      webhookAuthMiddleware(req, res, next) {
        if (overrides.webhookError) {
          return res.status(overrides.webhookError.status).json({ error: overrides.webhookError.message });
        }

        req.webhookTopic = overrides.webhookTopic || 'PRODUCTS_CREATE';
        req.webhookDomain = 'example.myshopify.com';
        req.parsedBody = overrides.parsedBody || { id: 101, title: 'Wireless Headphones' };
        next();
      }
    }
  });

  return { router, upsertCalls, deleteCalls };
}

test('GET / returns health metadata', async () => {
  const { router } = buildRouter();

  const { res } = await invokeRoute(router, 'get', '/');

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.message, 'Shopify Typesense App');
  assert.equal('tokenStatus' in res.body, false);
  assert.equal(res.body.endpoints['POST /sync/products'], 'Sync all products');
});

test('POST /sync/products returns sync result', async () => {
  const { router } = buildRouter({
    syncProducts: async () => ({ synced: 25, total: 25 })
  });

  const { res } = await invokeRoute(router, 'post', '/sync/products');

  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body, { success: true, synced: 25, total: 25 });
});

test('POST /sync/products returns 401 when admin auth fails', async () => {
  const { router } = buildRouter({
    adminAuthError: { status: 401, message: 'Unauthorized' }
  });

  const { res } = await invokeRoute(router, 'post', '/sync/products');

  assert.equal(res.statusCode, 401);
  assert.deepEqual(res.body, { error: 'Unauthorized' });
});

test('POST /sync/products returns 503 when admin auth is not configured', async () => {
  const router = proxyquire('../src/routes/index.js', {
    '../services/auth': {
      getTokenStatus: () => ({ cached: false, expiresAt: null, expiresIn: null }),
      forceRefreshToken: async () => {}
    },
    '../services/products': {
      initializeCollections: async () => {},
      syncProducts: async () => ({ synced: 0, total: 0 }),
      upsertProduct: async () => {},
      deleteProduct: async () => {}
    },
    '../services/webhooks': {
      registerWebhooks: async () => ({ success: true, message: 'Webhooks registered' })
    },
    '../middleware/adminAuth': {
      adminAuthMiddleware(req, res) {
        return res.status(503).json({ error: 'ADMIN_API_KEY is not configured' });
      }
    },
    '../middleware/webhookAuth': {
      webhookAuthMiddleware(req, res, next) {
        next();
      }
    }
  });

  const { res } = await invokeRoute(router, 'post', '/sync/products');

  assert.equal(res.statusCode, 503);
  assert.deepEqual(res.body, { error: 'ADMIN_API_KEY is not configured' });
});

test('POST /initialize returns a success payload', async () => {
  let initializeCalls = 0;
  const { router } = buildRouter({
    initializeCollections: async () => {
      initializeCalls += 1;
    }
  });

  const { res } = await invokeRoute(router, 'post', '/initialize');

  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body, { success: true, message: 'Collections initialized' });
  assert.equal(initializeCalls, 1);
});

test('POST /token/refresh returns token metadata', async () => {
  let refreshCalls = 0;
  const { router } = buildRouter({
    getTokenStatus: () => ({
      cached: true,
      expiresAt: '2026-03-18T12:00:00.000Z',
      expiresIn: 3600
    }),
    forceRefreshToken: async () => {
      refreshCalls += 1;
    }
  });

  const { res } = await invokeRoute(router, 'post', '/token/refresh');

  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body, {
    success: true,
    message: 'Token refreshed',
    expiresAt: '2026-03-18T12:00:00.000Z',
    expiresIn: 3600
  });
  assert.equal(refreshCalls, 1);
});

test('POST /webhooks/register returns registration result', async () => {
  let registerCalls = 0;
  const { router } = buildRouter({
    registerWebhooks: async () => {
      registerCalls += 1;
      return { success: true, message: 'Webhooks registered' };
    }
  });

  const { res } = await invokeRoute(router, 'post', '/webhooks/register');

  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body, { success: true, message: 'Webhooks registered' });
  assert.equal(registerCalls, 1);
});

test('POST /webhooks/shopify upserts product payloads for create and update topics', async () => {
  const cases = [
    { topic: 'PRODUCTS_UPDATE', expectedTitle: 'Noise Cancel Max' },
    { topic: 'PRODUCTS_CREATE', expectedTitle: 'Studio Speaker' }
  ];

  for (const { topic, expectedTitle } of cases) {
    const { router, upsertCalls, deleteCalls } = buildRouter({
      webhookTopic: topic,
      parsedBody: { id: 321, title: expectedTitle }
    });

    const { res } = await invokeRoute(router, 'post', '/webhooks/shopify');

    assert.equal(res.statusCode, 200);
    assert.equal(res.text, 'OK');
    assert.deepEqual(upsertCalls, [{ id: 321, title: expectedTitle }]);
    assert.deepEqual(deleteCalls, []);
  }
});

test('POST /webhooks/shopify deletes records for delete topics', async () => {
  const cases = ['PRODUCTS_DELETE'];

  for (const topic of cases) {
    const { router, upsertCalls, deleteCalls } = buildRouter({
      webhookTopic: topic,
      parsedBody: { id: 654 }
    });

    const { res } = await invokeRoute(router, 'post', '/webhooks/shopify');

    assert.equal(res.statusCode, 200);
    assert.equal(res.text, 'OK');
    assert.deepEqual(upsertCalls, []);
    assert.deepEqual(deleteCalls, [654]);
  }
});

test('POST /webhooks/shopify rejects delete payloads without a product id', async () => {
  const { router, deleteCalls } = buildRouter({
    webhookTopic: 'PRODUCTS_DELETE',
    parsedBody: {}
  });

  const { res } = await invokeRoute(router, 'post', '/webhooks/shopify');

  assert.equal(res.statusCode, 400);
  assert.deepEqual(res.body, { error: 'Invalid product data' });
  assert.deepEqual(deleteCalls, []);
});

test('POST /webhooks/shopify rejects missing product payloads for create and update topics', async () => {
  const { router, upsertCalls } = buildRouter({
    webhookTopic: 'PRODUCTS_CREATE',
    parsedBody: {}
  });

  const { res } = await invokeRoute(router, 'post', '/webhooks/shopify');

  assert.equal(res.statusCode, 400);
  assert.deepEqual(res.body, { error: 'Invalid product data' });
  assert.deepEqual(upsertCalls, []);
});

test('POST /sync/products returns 500 when syncing fails', async () => {
  const { router } = buildRouter({
    syncProducts: async () => {
      throw new Error('Sync failed');
    }
  });

  const { res } = await invokeRoute(router, 'post', '/sync/products');

  assert.equal(res.statusCode, 500);
  assert.deepEqual(res.body, { error: 'Sync failed' });
});

test('POST /initialize returns 500 when collection initialization fails', async () => {
  const { router } = buildRouter({
    initializeCollections: async () => {
      throw new Error('Initialize failed');
    }
  });

  const { res } = await invokeRoute(router, 'post', '/initialize');

  assert.equal(res.statusCode, 500);
  assert.deepEqual(res.body, { error: 'Initialize failed' });
});

test('POST /token/refresh returns 500 when token refresh fails', async () => {
  const { router } = buildRouter({
    forceRefreshToken: async () => {
      throw new Error('Refresh failed');
    }
  });

  const { res } = await invokeRoute(router, 'post', '/token/refresh');

  assert.equal(res.statusCode, 500);
  assert.deepEqual(res.body, { error: 'Refresh failed' });
});

test('POST /webhooks/register returns 500 when webhook registration fails', async () => {
  const { router } = buildRouter({
    registerWebhooks: async () => {
      throw new Error('Register failed');
    }
  });

  const { res } = await invokeRoute(router, 'post', '/webhooks/register');

  assert.equal(res.statusCode, 500);
  assert.deepEqual(res.body, { error: 'Register failed' });
});

test('POST /webhooks/shopify returns 500 when product upsert fails', async () => {
  const { router } = buildRouter({
    webhookTopic: 'PRODUCTS_UPDATE',
    parsedBody: { id: 777, title: 'Broken Product' },
    upsertProduct: async () => {
      throw new Error('Upsert failed');
    }
  });

  const { res } = await invokeRoute(router, 'post', '/webhooks/shopify');

  assert.equal(res.statusCode, 500);
  assert.deepEqual(res.body, { error: 'Upsert failed' });
});
