const test = require('node:test');
const assert = require('node:assert/strict');
const proxyquire = require('proxyquire').noCallThru().noPreserveCache();

function withShopifyEnv() {
  const originalEnv = {
    SHOPIFY_STORE_URL: process.env.SHOPIFY_STORE_URL,
    SHOPIFY_CLIENT_ID: process.env.SHOPIFY_CLIENT_ID,
    SHOPIFY_CLIENT_SECRET: process.env.SHOPIFY_CLIENT_SECRET
  };

  process.env.SHOPIFY_STORE_URL = 'example.myshopify.com';
  process.env.SHOPIFY_CLIENT_ID = 'client-id';
  process.env.SHOPIFY_CLIENT_SECRET = 'client-secret';

  return () => {
    for (const [key, value] of Object.entries(originalEnv)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  };
}

test('getAccessToken caches tokens until refresh buffer is reached', async () => {
  const restoreEnv = withShopifyEnv();
  let calls = 0;
  const auth = proxyquire('../src/services/auth', {
    axios: {
      post: async () => {
        calls += 1;
        return {
          data: {
            access_token: `token-${calls}`,
            expires_in: 3600
          }
        };
      }
    }
  });

  try {
    const first = await auth.getAccessToken();
    const second = await auth.getAccessToken();

    assert.equal(first, 'token-1');
    assert.equal(second, 'token-1');
    assert.equal(calls, 1);
    assert.equal(auth.getTokenStatus().cached, true);
  } finally {
    restoreEnv();
  }
});

test('forceRefreshToken clears cache and fetches a new token', async () => {
  const restoreEnv = withShopifyEnv();
  let calls = 0;
  const auth = proxyquire('../src/services/auth', {
    axios: {
      post: async () => {
        calls += 1;
        return {
          data: {
            access_token: `token-${calls}`,
            expires_in: 3600
          }
        };
      }
    }
  });

  try {
    await auth.getAccessToken();
    const refreshed = await auth.forceRefreshToken();

    assert.equal(refreshed, 'token-2');
    assert.equal(calls, 2);
  } finally {
    restoreEnv();
  }
});

test('startAutoRefresh schedules token refreshes on the provided interval', async () => {
  const restoreEnv = withShopifyEnv();
  const intervals = [];
  const originalSetInterval = global.setInterval;
  let calls = 0;

  global.setInterval = (handler, intervalMs) => {
    intervals.push({ handler, intervalMs });
    return { intervalMs };
  };

  const auth = proxyquire('../src/services/auth', {
    axios: {
      post: async () => {
        calls += 1;
        return {
          data: {
            access_token: `token-${calls}`,
            expires_in: 3600
          }
        };
      }
    }
  });

  try {
    const timer = auth.startAutoRefresh(12345);

    assert.deepEqual(timer, { intervalMs: 12345 });
    assert.equal(intervals.length, 1);
    assert.equal(intervals[0].intervalMs, 12345);

    await intervals[0].handler();

    assert.equal(calls, 1);
  } finally {
    global.setInterval = originalSetInterval;
    restoreEnv();
  }
});
