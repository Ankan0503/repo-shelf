// Shared configuration for Repo Shelf's background service worker and content script.
// Fill these two values after deploying the Cloudflare Worker and creating your GitHub OAuth App.

globalThis.SHELF_CONFIG = {
  // Example: "https://repo-shelf-api.yourname.workers.dev"
  API_BASE: "https://REPLACE_WITH_YOUR_WORKER.workers.dev",
  // Public GitHub OAuth App Client ID (never put client_secret here)
  GITHUB_CLIENT_ID: "REPLACE_WITH_GITHUB_CLIENT_ID",
};
