const productSchema = {
  name: 'products',
  enable_nested_fields: true,
  fields: [
    { name: 'id', type: 'string' },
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
function transformProduct(product) {
  return {
    id: product.id.toString(),
    handle: product.handle || '',
    title: product.title || '',
    body_html: product.body_html || '',
    vendor: product.vendor || '',
    product_type: product.product_type || '',
    tags: product.tags ? product.tags.split(',').map(t => t.trim()) : [],
    variants: product.variants?.map(variant => ({
      ...variant,
      id: variant.id ? variant.id.toString() : null,
      inventory_item_id: variant.inventory_item_id ? variant.inventory_item_id.toString() : null,
      product_id: variant.product_id ? variant.product_id.toString() : null
    })) || [],
    price: product.variants && product.variants.length > 0 
      ? parseFloat(product.variants[0].price) 
      : 0,
    created_at: new Date(product.created_at).getTime(),
    updated_at: new Date(product.updated_at).getTime(),
    image: product.image ? product.image.src : ''
  };
}

module.exports = {
  productSchema,
  transformProduct
};
