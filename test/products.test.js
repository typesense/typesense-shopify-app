const test = require('node:test');
const assert = require('node:assert/strict');
const proxyquire = require('proxyquire').noCallThru().noPreserveCache();

test('transformProduct normalizes Shopify product payloads for Typesense', () => {
  const { transformProduct } = require('../src/schemas/product');

  const product = {
    id: 123,
    handle: 'wireless-headphones',
    title: 'Wireless Headphones',
    body_html: '<p>Immersive sound</p>',
    vendor: 'Acme Audio',
    product_type: 'Headphones',
    tags: 'wireless, bluetooth , over-ear',
    created_at: '2026-01-01T10:00:00.000Z',
    updated_at: '2026-01-02T11:30:00.000Z',
    image: { src: 'https://cdn.example.com/product.png' },
    variants: [
      {
        id: 456,
        product_id: 123,
        inventory_item_id: 789,
        price: '199.00'
      }
    ]
  };

  assert.deepEqual(transformProduct(product), {
    id: '123',
    handle: 'wireless-headphones',
    title: 'Wireless Headphones',
    body_html: '<p>Immersive sound</p>',
    vendor: 'Acme Audio',
    product_type: 'Headphones',
    tags: ['wireless', 'bluetooth', 'over-ear'],
    variants: [
      {
        id: '456',
        product_id: '123',
        inventory_item_id: '789',
        price: '199.00'
      }
    ],
    price: 199,
    created_at: new Date('2026-01-01T10:00:00.000Z').getTime(),
    updated_at: new Date('2026-01-02T11:30:00.000Z').getTime(),
    image: 'https://cdn.example.com/product.png'
  });
});

test('transformProduct accepts tag arrays from webhook payloads', () => {
  const { transformProduct } = require('../src/schemas/product');

  const product = {
    id: 124,
    title: 'Noise Cancel Max',
    tags: ['wireless', ' premium ', ''],
    created_at: '2026-01-01T10:00:00.000Z',
    updated_at: '2026-01-02T11:30:00.000Z',
    variants: []
  };

  const transformed = transformProduct(product);

  assert.deepEqual(transformed.tags, ['wireless', 'premium']);
});

test('transformProduct omits image when the source image is missing', () => {
  const { transformProduct } = require('../src/schemas/product');

  const transformed = transformProduct({
    id: 126,
    title: 'No Image Product',
    created_at: '2026-01-01T10:00:00.000Z',
    updated_at: '2026-01-02T11:30:00.000Z',
    variants: []
  });

  assert.equal('image' in transformed, false);
});

test('transformProduct throws a clear error for missing timestamps', () => {
  const { transformProduct } = require('../src/schemas/product');

  assert.throws(
    () => transformProduct({
      id: 125,
      title: 'Broken Product',
      variants: [],
      updated_at: '2026-01-02T11:30:00.000Z'
    }),
    /missing a valid created_at timestamp/
  );
});

test('initializeCollections creates products collection only when missing', async () => {
  const createCalls = [];
  const products = proxyquire('../src/services/products', {
    '../config/shopify': {},
    '../config/typesense': {
      collections(name) {
        if (name === 'products') {
          return {
            retrieve: async () => {
              throw new Error('missing');
            }
          };
        }

        if (name === undefined) {
          return {
            create: async (schema) => createCalls.push(schema)
          };
        }

        throw new Error(`Unexpected collection lookup: ${name}`);
      }
    },
    './auth': {}
  });

  await products.initializeCollections();

  assert.equal(createCalls.length, 1);
  assert.equal(createCalls[0].name, 'products');
});

test('syncProducts paginates Shopify products and imports each page incrementally', async () => {
  const imported = [];
  const calls = [];

  const shopifyProductPages = [
    {
      data: [
        {
          id: 1,
          title: 'Wireless Headphones',
          created_at: '2026-01-01T00:00:00.000Z',
          updated_at: '2026-01-01T00:00:00.000Z',
          variants: [{ id: 11, product_id: 1, inventory_item_id: 21, price: '199.00' }]
        }
      ],
      pageInfo: {
        nextPage: {
          query: { page_info: 'cursor-2' }
        }
      }
    },
    {
      data: [
        {
          id: 2,
          title: 'Studio Headset Pro',
          created_at: '2026-01-01T00:00:00.000Z',
          updated_at: '2026-01-01T00:00:00.000Z',
          variants: [{ id: 12, product_id: 2, inventory_item_id: 22, price: '249.00' }]
        }
      ],
      pageInfo: undefined
    }
  ];

  const products = proxyquire('../src/services/products', {
    '../config/shopify': {
      rest: {
        Product: {
          all: async (params) => {
            calls.push(params);
            return shopifyProductPages.shift();
          }
        }
      }
    },
    '../config/typesense': {
      collections(name) {
        assert.equal(name, 'products');
        return {
          documents() {
            return {
              import: async (docs, options) => {
                imported.push({ docs, options });
                return docs.map(() => ({ success: true }));
              }
            };
          }
        };
      }
    },
    './auth': {
      createSession: async () => ({ shop: 'example.myshopify.com', accessToken: 'token' })
    }
  });

  const result = await products.syncProducts();

  assert.deepEqual(result, { synced: 2, total: 2 });
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0], {
    session: { shop: 'example.myshopify.com', accessToken: 'token' },
    limit: 250
  });
  assert.deepEqual(calls[1], {
    session: { shop: 'example.myshopify.com', accessToken: 'token' },
    limit: 250,
    page_info: 'cursor-2'
  });
  assert.equal(imported.length, 2);
  assert.equal(imported[0].docs.length, 1);
  assert.equal(imported[1].docs.length, 1);
  assert.deepEqual(imported[0].options, { action: 'upsert' });
  assert.deepEqual(imported[1].options, { action: 'upsert' });
});

test('syncProducts surfaces partial Typesense import failures with progress context', async () => {
  const products = proxyquire('../src/services/products', {
    '../config/shopify': {
      rest: {
        Product: {
          all: async () => ({
            data: [
              {
                id: 1,
                title: 'Wireless Headphones',
                created_at: '2026-01-01T00:00:00.000Z',
                updated_at: '2026-01-01T00:00:00.000Z',
                variants: [{ id: 11, product_id: 1, inventory_item_id: 21, price: '199.00' }]
              }
            ],
            pageInfo: undefined
          })
        }
      }
    },
    '../config/typesense': {
      collections(name) {
        assert.equal(name, 'products');
        return {
          documents() {
            return {
              import: async () => [{ success: false, error: 'Field created_at must be an int64.' }]
            };
          }
        };
      }
    },
    './auth': {
      createSession: async () => ({ shop: 'example.myshopify.com', accessToken: 'token' })
    }
  });

  await assert.rejects(
    () => products.syncProducts(),
    /Failed to sync products after syncing 0 of 1 fetched products across 1 page\(s\): Typesense import failed for 1 of 1 documents on page 1: Field created_at must be an int64\./
  );
});

test('upsertProduct transforms and upserts a single product document', async () => {
  const upsertCalls = [];
  const products = proxyquire('../src/services/products', {
    '../config/shopify': {},
    '../config/typesense': {
      collections(name) {
        assert.equal(name, 'products');
        return {
          documents() {
            return {
              upsert: async (doc) => {
                upsertCalls.push(doc);
              }
            };
          }
        };
      }
    },
    './auth': {}
  });

  await products.upsertProduct({
    id: 10,
    title: 'Single Product',
    tags: 'featured',
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-02T00:00:00.000Z',
    variants: [{ id: 101, product_id: 10, inventory_item_id: 201, price: '99.00' }]
  });

  assert.equal(upsertCalls.length, 1);
  assert.equal(upsertCalls[0].id, '10');
  assert.equal(upsertCalls[0].title, 'Single Product');
  assert.deepEqual(upsertCalls[0].tags, ['featured']);
});

test('deleteProduct deletes a single document by product id', async () => {
  const deletedIds = [];
  const products = proxyquire('../src/services/products', {
    '../config/shopify': {},
    '../config/typesense': {
      collections(name) {
        assert.equal(name, 'products');
        return {
          documents(id) {
            deletedIds.push(id);
            return {
              delete: async () => {}
            };
          }
        };
      }
    },
    './auth': {}
  });

  await products.deleteProduct(55);

  assert.deepEqual(deletedIds, ['55']);
});
