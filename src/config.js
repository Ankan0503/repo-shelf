// Shared configuration for Repo Shelf's background service worker and content script.
// Fill these two values after deploying the Cloudflare Worker and creating your GitHub OAuth App.

globalThis.SHELF_CONFIG = {
  // Example: "https://repo-shelf-api.yourname.workers.dev"
  API_BASE: "https://repo-shelf-api.ankangiri05.workers.dev",
  // Public GitHub OAuth App Client ID (never put client_secret here)
  GITHUB_CLIENT_ID: "Ov23liUPgKSzxybspxjj",
};
