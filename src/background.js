importScripts("config.js");

const AUTH_KEY = "shelf:auth";

function isConfigured() {
  const { API_BASE, GITHUB_CLIENT_ID } = globalThis.SHELF_CONFIG || {};
  return (
    typeof API_BASE === "string" &&
    API_BASE.startsWith("https://") &&
    !API_BASE.includes("REPLACE_WITH_") &&
    typeof GITHUB_CLIENT_ID === "string" &&
    GITHUB_CLIENT_ID.length > 0 &&
    !GITHUB_CLIENT_ID.includes("REPLACE_WITH_")
  );
}

async function getAuth() {
  try {
    const got = await chrome.storage.local.get(AUTH_KEY);
    const auth = got[AUTH_KEY];
    if (auth && typeof auth.token === "string" && typeof auth.login === "string") {
      return auth;
    }
  } catch {
    /* ignore storage errors */
  }
  return null;
}

async function loginWithGitHub() {
  if (!isConfigured()) {
    throw new Error("Configure API_BASE and GITHUB_CLIENT_ID in src/config.js first.");
  }

  const { API_BASE, GITHUB_CLIENT_ID } = globalThis.SHELF_CONFIG;
  const redirectUri = chrome.identity.getRedirectURL();
  const state = crypto.randomUUID();

  const authUrl = new URL("https://github.com/login/oauth/authorize");
  authUrl.searchParams.set("client_id", GITHUB_CLIENT_ID);
  authUrl.searchParams.set("redirect_uri", redirectUri);
  authUrl.searchParams.set("scope", "read:user");
  authUrl.searchParams.set("state", state);

  const callbackUrl = await chrome.identity.launchWebAuthFlow({
    url: authUrl.toString(),
    interactive: true,
  });

  if (!callbackUrl) {
    throw new Error("GitHub sign-in was cancelled.");
  }

  const params = new URL(callbackUrl).searchParams;
  const error = params.get("error_description") || params.get("error");
  if (error) {
    throw new Error(error);
  }
  if (params.get("state") !== state) {
    throw new Error("OAuth state mismatch. Please try signing in again.");
  }

  const code = params.get("code");
  if (!code) {
    throw new Error("Missing OAuth code from GitHub.");
  }

  const res = await fetch(`${API_BASE.replace(/\/+$/, "")}/auth/exchange`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ code, redirect_uri: redirectUri }),
  });

  const data = await res.json();
  if (!res.ok || !data.access_token || !data.login) {
    throw new Error(data.error || "Failed to exchange GitHub OAuth code.");
  }

  const auth = { token: data.access_token, login: data.login };
  await chrome.storage.local.set({ [AUTH_KEY]: auth });
  return auth;
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || typeof msg.type !== "string") return false;

  if (msg.type === "SHELF_GET_AUTH") {
    getAuth().then((auth) => sendResponse({ ok: true, auth }));
    return true;
  }

  if (msg.type === "SHELF_LOGIN") {
    loginWithGitHub()
      .then((auth) => sendResponse({ ok: true, auth }))
      .catch((err) => sendResponse({ ok: false, error: err.message || "Sign-in failed." }));
    return true;
  }

  if (msg.type === "SHELF_LOGOUT") {
    chrome.storage.local
      .remove(AUTH_KEY)
      .then(() => sendResponse({ ok: true }))
      .catch(() => sendResponse({ ok: false }));
    return true;
  }

  return false;
});
