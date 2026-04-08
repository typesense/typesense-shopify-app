const shopify = require('../config/shopify');
const typesense = require('../config/typesense');
const { productSchema, transformProduct } = require('../schemas/product');
const { createSession } = require('./auth');

function parseImportResults(importResults) {
  if (Array.isArray(importResults)) {
    return importResults;
  }

  if (typeof importResults === 'string') {
    return importResults
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  }

  return [];
}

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
  let totalProducts = 0;
  let syncedProducts = 0;
  let pageInfo;
  let pageNumber = 0;

  console.log('Starting product sync...');

  try {
    do {
      pageNumber += 1;
      const response = await shopify.rest.Product.all({
        session,
        limit: 250,
        ...pageInfo?.nextPage?.query,
      });

      const batchProducts = response.data || [];
      const documents = batchProducts.map(transformProduct);
      totalProducts += batchProducts.length;

      console.log(`Fetched ${batchProducts.length} products (total: ${totalProducts})`);

      if (documents.length > 0) {
        const importResults = await typesense.collections('products')
          .documents()
          .import(documents, { action: 'upsert' });
        const parsedResults = parseImportResults(importResults);
        const failedDocuments = parsedResults.filter((result) => result.success === false || result.error);

        if (failedDocuments.length > 0) {
          const firstError = failedDocuments[0].error || 'Unknown Typesense import error';
          throw new Error(
            `Typesense import failed for ${failedDocuments.length} of ${documents.length} documents on page ${pageNumber}: ${firstError}`
          );
        }

        syncedProducts += documents.length;
      }

      pageInfo = response.pageInfo;
    } while (pageInfo?.nextPage);

    console.log(`Total products fetched: ${totalProducts}`);
    console.log(`Synced ${syncedProducts} products`);
    return { synced: syncedProducts, total: totalProducts };
  } catch (error) {
    console.error('Failed to sync products:', error.message);
    throw new Error(
      `Failed to sync products after syncing ${syncedProducts} of ${totalProducts} fetched products across ${pageNumber} page(s): ${error.message}`
    );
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
