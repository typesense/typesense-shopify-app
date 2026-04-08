function adminAuthMiddleware(req, res, next) {
  const configuredKey = process.env.ADMIN_API_KEY;

  if (!configuredKey) {
    return res.status(503).json({ error: 'ADMIN_API_KEY is not configured' });
  }

  const providedKey = req.get('x-admin-api-key');

  if (providedKey !== configuredKey) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  next();
}

module.exports = {
  adminAuthMiddleware
};
