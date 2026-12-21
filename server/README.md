# Repo Shelf API (Cloudflare Worker + KV)

This folder contains the serverless backend that lets each GitHub user **edit only their own folders** while letting **anyone else with Repo Shelf view them**.

## Setup

1. **Install dependencies**
   ```bash
   cd server
   npm install
   ```

2. **Log in to Cloudflare**
   ```bash
   npx wrangler login
   ```

3. **Create the KV namespace**
   ```bash
   npx wrangler kv namespace create SHELF_KV
   ```
   Copy the `id` printed by Wrangler and paste it into `server/wrangler.toml` under `[[kv_namespaces]]`.

4. **Create a GitHub OAuth App**
   - Go to **GitHub → Settings → Developer settings → OAuth Apps → New OAuth App**
   - **Authorization callback URL:** `https://<YOUR_EXTENSION_ID>.chromiumapp.org/`
   - Copy the **Client ID** into:
     - `server/wrangler.toml` (`GITHUB_CLIENT_ID`)
     - `src/config.js` (`GITHUB_CLIENT_ID`)
   - Store the **Client Secret** securely in Cloudflare (never commit it):
     ```bash
     npx wrangler secret put GITHUB_CLIENT_SECRET
     ```

5. **Deploy the Worker**
   ```bash
   npx wrangler deploy
   ```
   Copy the deployed `https://repo-shelf-api.<your-subdomain>.workers.dev` URL into `src/config.js` (`API_BASE`).
