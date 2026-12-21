# Privacy Policy for Repo Shelf

**Last updated:** December 2026

Repo Shelf ("the extension") is an open-source browser extension designed to help users organize their GitHub repositories into custom topic-based folders and optionally publish those folders for other Repo Shelf users to view.

### 1. Information Collection and Use
Repo Shelf does **not** use ads, tracking, or analytics, and does **not** sell any user data.

- **Local Storage (`chrome.storage.local`):** Your folders are cached locally on your device. If you choose to sign in with GitHub to publish your folders, your GitHub username and OAuth access token are also stored locally in `chrome.storage.local` on your device until you sign out or uninstall the extension.
- **GitHub OAuth Sign-In (optional):** When you click **Sign in to publish**, the extension uses `chrome.identity` with the minimal `read:user` scope solely to verify your GitHub username so that only you can edit and publish folders for your own profile. The OAuth authorization code is exchanged through the Repo Shelf backend (`https://repo-shelf-api.ankangiri05.workers.dev`), which does **not** store your access token.
- **Published Folders (Cloudflare Worker + KV):** When you are signed in and edit your own profile's folders, your folder configuration (GitHub username, folder names, manually added repository names, excluded repository names, and update timestamp) is saved to Cloudflare KV via the Repo Shelf API so other Repo Shelf users visiting your GitHub profile can view them in read-only mode. Visiting another user's profile sends only an unauthenticated `GET` request to fetch that user's published folders.
- **GitHub Public API:** The extension makes read-only requests to GitHub's public API (`https://api.github.com/users/<user>/repos`) to retrieve public topic tags for repository matching, cached briefly in `sessionStorage`.
- **Clipboard Access:** The "Copy config" button uses the `clipboardWrite` permission solely upon user action to write the exported configuration JSON to the clipboard.

### 2. Managing or Deleting Your Data
- **Sign out:** Click **Sign out** inside edit mode to remove your GitHub OAuth token from local browser storage. You can also revoke Repo Shelf's access at any time in **GitHub → Settings → Applications → Authorized OAuth Apps**.
- **Remove published folders:** Delete your folders in edit mode while signed in to update your published record in Cloudflare KV to an empty list.

### 3. Changes to This Policy
If any changes are made to this policy, they will be reflected directly in this repository.

### 4. Contact
If you have questions about this privacy policy or want data removed, please open an issue at:
https://github.com/Ankan0503/repo-shelf/issues
