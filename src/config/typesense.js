const Typesense = require('typesense');

const typesense = new Typesense.Client({
  nodes: [{
    host: process.env.TYPESENSE_HOST,
    port: parseInt(process.env.TYPESENSE_PORT, 10) || 443,
    protocol: process.env.TYPESENSE_PROTOCOL || 'https'
  }],
  apiKey: process.env.TYPESENSE_API_KEY,
  connectionTimeoutSeconds: 10
});

module.exports = typesense;
