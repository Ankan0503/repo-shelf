/**
 * Repo Shelf API — Cloudflare Worker + KV
 *
 * Routes:
 *   POST /auth/exchange   Exchange GitHub OAuth code for an access token + login
 *   GET  /folders/:owner  Public read of :owner's published folder structure
 *   PUT  /folders/:owner  Owner-only write (verifies GitHub token login === :owner)
 */

const NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const NAME_MAX = 50;
const DEFAULT_MAX_VISIBLE = 5;

function clampMaxVisible(n) {
  const num = Number(n);
  if (!Number.isFinite(num)) return DEFAULT_MAX_VISIBLE;
  return Math.max(1, Math.min(50, Math.round(num)));
}

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, PUT, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
};

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json",
      ...CORS_HEADERS,
      ...extraHeaders,
    },
  });
}

function validateFolders(folders) {
  if (!Array.isArray(folders) || folders.length > 200) return null;
  const seen = new Set();
  const cleaned = [];
  for (const f of folders) {
    if (!f || typeof f.name !== "string") return null;
    const name = f.name.trim();
    if (!name || name.length > NAME_MAX || !NAME_RE.test(name) || seen.has(name)) {
      return null;
    }
    seen.add(name);
    const add = Array.isArray(f.add) ? f.add.map(String).slice(0, 1000) : [];
    const exclude = Array.isArray(f.exclude) ? f.exclude.map(String).slice(0, 1000) : [];
    cleaned.push({ name, add, exclude });
  }
  return cleaned;
}

async function fetchGitHubUser(token) {
  const res = await fetch("https://api.github.com/user", {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "User-Agent": "repo-shelf-api",
    },
  });
  if (!res.ok) return null;
  const user = await res.json();
  return user && typeof user.login === "string" ? user : null;
}

async function handleAuthExchange(request, env) {
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: "Invalid JSON body" }, 400);
  }

  const { code, redirect_uri } = body || {};
  if (!code || typeof code !== "string") {
    return json({ error: "Missing OAuth code" }, 400);
  }
  if (!env.GITHUB_CLIENT_ID || !env.GITHUB_CLIENT_SECRET) {
    return json({ error: "Server OAuth credentials not configured" }, 500);
  }

  const tokenRes = await fetch("https://github.com/login/oauth/access_token", {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
      "User-Agent": "repo-shelf-api",
    },
    body: JSON.stringify({
      client_id: env.GITHUB_CLIENT_ID,
      client_secret: env.GITHUB_CLIENT_SECRET,
      code,
      ...(redirect_uri ? { redirect_uri } : {}),
    }),
  });

  const tokenData = await tokenRes.json();
  if (!tokenRes.ok || !tokenData.access_token) {
    return json(
      { error: tokenData.error_description || tokenData.error || "OAuth exchange failed" },
      400
    );
  }

  const user = await fetchGitHubUser(tokenData.access_token);
  if (!user) {
    return json({ error: "Could not verify GitHub user" }, 401);
  }

  return json({
    access_token: tokenData.access_token,
    login: user.login,
    avatar_url: user.avatar_url || null,
  });
}

async function handleGetFolders(owner, env) {
  const key = `folders:${owner.toLowerCase()}`;
  const stored = await env.SHELF_KV.get(key, "json");
  return json(
    {
      owner,
      folders: Array.isArray(stored?.folders) ? stored.folders : [],
      maxVisible: clampMaxVisible(stored?.maxVisible),
      updatedAt: stored?.updatedAt || null,
    },
    200,
    { "Cache-Control": "public, max-age=30" }
  );
}

async function handlePutFolders(owner, request, env) {
  const authHeader = request.headers.get("Authorization") || "";
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  if (!match) {
    return json({ error: "Missing Bearer token" }, 401);
  }

  const user = await fetchGitHubUser(match[1]);
  if (!user) {
    return json({ error: "Invalid or expired GitHub token" }, 401);
  }
  if (user.login.toLowerCase() !== owner.toLowerCase()) {
    return json(
      { error: `Signed in as @${user.login}, which cannot edit @${owner}'s folders` },
      403
    );
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: "Invalid JSON body" }, 400);
  }

  const folders = validateFolders(body?.folders);
  if (!folders) {
    return json({ error: "Invalid folders payload" }, 400);
  }

  const key = `folders:${owner.toLowerCase()}`;
  const existing = body?.maxVisible === undefined ? await env.SHELF_KV.get(key, "json") : null;
  const maxVisible =
    body?.maxVisible !== undefined
      ? clampMaxVisible(body.maxVisible)
      : clampMaxVisible(existing?.maxVisible);

  const record = {
    owner: user.login,
    folders,
    maxVisible,
    updatedAt: new Date().toISOString(),
  };

  await env.SHELF_KV.put(key, JSON.stringify(record));
  return json({ ok: true, ...record });
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";

    if (request.method === "POST" && path === "/auth/exchange") {
      return handleAuthExchange(request, env);
    }

    const folderMatch = path.match(/^\/folders\/([^/]+)$/);
    if (folderMatch) {
      const owner = decodeURIComponent(folderMatch[1]);
      if (request.method === "GET") {
        return handleGetFolders(owner, env);
      }
      if (request.method === "PUT") {
        return handlePutFolders(owner, request, env);
      }
    }

    if (request.method === "GET" && path === "/health") {
      return json({ ok: true });
    }

    return json({ error: "Not found" }, 404);
  },
};
