const express = require('express');
const routes = require('./routes');

const app = express();

// Use text body parser for Shopify webhook validation
app.use('/webhooks/shopify', express.text({ type: '*/*' }));
app.use(express.json());

// Mount routes
app.use('/', routes);

module.exports = app;
