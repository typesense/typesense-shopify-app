const shopify = require('../config/shopify');
const typesense = require('../config/typesense');
const { productSchema, transformProduct } = require('../schemas/product');
const { createSession } = require('./auth');

/**
 * Initialize Typesense collections
 */
async function initializeCollections() {
  const existing = await typesense.collections('products').retrieve().catch(() => null);
  if (existing) {
    console.log('Skipping initialization: Products collection already exists');
    return;
  }
  await typesense.collections().create(productSchema);
  console.log('Products collection initialized');
}

/**
 * Sync all products from Shopify to Typesense
 */
async function syncProducts() {
  const session = await createSession();
  let products = [];
  let pageInfo;

  console.log('Starting product sync...');

  do {
    const response = await shopify.rest.Product.all({
      session,
      limit: 250,
      ...pageInfo?.nextPage?.query,
    });

    const batchProducts = response.data || [];
    products = products.concat(batchProducts);
    console.log(`Fetched ${batchProducts.length} products (total: ${products.length})`);
    
    pageInfo = response.pageInfo;
  } while (pageInfo?.nextPage);

  console.log(`Total products fetched: ${products.length}`);

  // Transform and index products
  const documents = products.map(transformProduct);

  // Batch import to Typesense
  try {
    await typesense.collections('products')
      .documents()
      .import(documents, { action: 'upsert' });

    console.log(`Synced ${documents.length} products`);
    return { synced: documents.length, total: products.length };
  } catch (error) {
    console.error('Failed to sync products:', error.message);
    throw new Error('Failed to sync products');
  }
}

/**
 * Upsert a single product to Typesense
 */
async function upsertProduct(product) {
  const doc = transformProduct(product);
  await typesense.collections('products').documents().upsert(doc);
}

/**
 * Delete a product from Typesense
 */
async function deleteProduct(productId) {
  await typesense.collections('products')
    .documents(productId.toString())
    .delete();
}

module.exports = {
  initializeCollections,
  syncProducts,
  upsertProduct,
  deleteProduct
};
