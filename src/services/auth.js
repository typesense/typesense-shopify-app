const axios = require('axios');

// Token management
let cachedToken = null;
let tokenExpiry = null;

/**
 * Get or refresh access token using client credentials grant
 * @returns {Promise<string>} Access token
 */
async function getAccessToken() {
  // Return cached token if still valid (with 5 min buffer)
  if (cachedToken && tokenExpiry && Date.now() < tokenExpiry - 300000) {
    return cachedToken;
  }

  try {
    const response = await axios.post(
      `https://${process.env.SHOPIFY_SHOP_NAME}/admin/oauth/access_token`,
      new URLSearchParams({
        grant_type: 'client_credentials',
        client_id: process.env.SHOPIFY_CLIENT_ID,
        client_secret: process.env.SHOPIFY_CLIENT_SECRET
      }),
      {
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded'
        }
      }
    );

    cachedToken = response.data.access_token;
    tokenExpiry = Date.now() + (response.data.expires_in * 1000);
    
    console.log('Access token obtained, expires in:', response.data.expires_in, 'seconds');
    return cachedToken;
  } catch (error) {
    console.error('Failed to get access token:', error.response?.data || error.message);
    throw new Error('Failed to obtain access token');
  }
}

/**
 * Create a Shopify session with current access token
 * @returns {Promise<Object>} Session object
 */
async function createSession() {
  const accessToken = await getAccessToken();
  return {
    shop: process.env.SHOPIFY_SHOP_NAME,
    accessToken: accessToken
  };
}

/**
 * Force refresh the token by clearing the cache
 * @returns {Promise<string>} New access token
 */
async function forceRefreshToken() {
  cachedToken = null;
  tokenExpiry = null;
  return getAccessToken();
}

/**
 * Get current token status
 * @returns {Object} Token status
 */
function getTokenStatus() {
  return {
    cached: !!cachedToken,
    expiresAt: tokenExpiry ? new Date(tokenExpiry).toISOString() : null,
    expiresIn: tokenExpiry ? Math.floor((tokenExpiry - Date.now()) / 1000) : null
  };
}

/**
 * Start auto-refresh interval for token
 * @param {number} intervalMs - Interval in milliseconds (default: 23 hours)
 * @returns {NodeJS.Timeout} Interval ID
 */
function startAutoRefresh(intervalMs = 23 * 60 * 60 * 1000) {
  return setInterval(async () => {
    try {
      console.log('Auto-refreshing access token...');
      await forceRefreshToken();
    } catch (error) {
      console.error('Failed to auto-refresh token:', error.message);
    }
  }, intervalMs);
}

module.exports = {
  getAccessToken,
  createSession,
  forceRefreshToken,
  getTokenStatus,
  startAutoRefresh
};
