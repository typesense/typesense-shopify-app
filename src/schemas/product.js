const productSchema = {
  name: 'products',
  enable_nested_fields: true,
  fields: [
    { name: 'handle', type: 'string', optional: true },
    { name: 'title', type: 'string' },
    { name: 'body_html', type: 'string', optional: true },
    { name: 'vendor', type: 'string', facet: true },
    { name: 'product_type', type: 'string', facet: true },
    { name: 'tags', type: 'string[]', facet: true },
    { name: 'variants', type: 'object[]', optional: true },
    { name: 'variants.weight', type: 'float[]', optional: true },
    { name: 'price', type: 'float', optional: true },
    { name: 'created_at', type: 'int64' },
    { name: 'updated_at', type: 'int64' },
    { name: 'image', type: 'string', optional: true }
  ],
  default_sorting_field: 'created_at'
};

/**
 * Transform a Shopify product to a Typesense document
 */
function normalizeTags(tags, productId) {
  if (!tags) {
    return [];
  }

  if (Array.isArray(tags)) {
    return tags.map((tag) => String(tag).trim()).filter(Boolean);
  }

  if (typeof tags === 'string') {
    return tags.split(',').map((tag) => tag.trim()).filter(Boolean);
  }

  throw new Error(`Unsupported tags format for product ${productId || 'unknown'}`);
}

function normalizeTimestamp(value, fieldName, productId) {
  const timestamp = new Date(value).getTime();

  if (Number.isNaN(timestamp)) {
    throw new Error(`Product ${productId || 'unknown'} is missing a valid ${fieldName} timestamp`);
  }

  return timestamp;
}

function transformProduct(product) {
  const document = {
    id: product.id.toString(),
    handle: product.handle || '',
    title: product.title || '',
    body_html: product.body_html || '',
    vendor: product.vendor || '',
    product_type: product.product_type || '',
    tags: normalizeTags(product.tags, product.id),
    variants: product.variants?.map(variant => ({
      ...variant,
      id: variant.id ? variant.id.toString() : null,
      inventory_item_id: variant.inventory_item_id ? variant.inventory_item_id.toString() : null,
      product_id: variant.product_id ? variant.product_id.toString() : null
    })) || [],
    price: product.variants && product.variants.length > 0 
      ? parseFloat(product.variants[0].price) 
      : 0,
    created_at: normalizeTimestamp(product.created_at, 'created_at', product.id),
    updated_at: normalizeTimestamp(product.updated_at, 'updated_at', product.id)
  };

  if (product.image?.src) {
    document.image = product.image.src;
  }

  return document;
}

module.exports = {
  productSchema,
  transformProduct
};
