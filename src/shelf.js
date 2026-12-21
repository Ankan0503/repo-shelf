// Repo Shelf — folders on the GitHub repositories tab.
//
// Folders are yours and live in this browser (chrome.storage.local), one set
// per profile you look at. They start empty: nothing is fetched or invented.
// chrome.storage.local survives page reloads, extension reloads and updates;
// only uninstalling the extension clears it.
//
// A folder's name is a GitHub topic. Any repo carrying exactly that topic is
// filed automatically, and can be unticked to keep it out without touching the
// repo. Repos can also be ticked in by hand, and a repo can sit in as many
// folders as you like.
//
// Topics come from the API, not the page: GitHub shows at most seven topic
// tags per repo on this tab, so a matching topic can be missing from the
// markup. The page's tags are only a fallback when the API is unreachable.

(() => {
  const CACHE_MS = 60 * 1000;
  // GitHub's own topic format: lowercase letters and digits, single hyphens.
  const NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
  const NAME_MAX = 50;

  const SEL = {
    list: ["#user-repositories-list", "turbo-frame#repo-list"],
    items: [
      "#user-repositories-list ul > li",
      "turbo-frame#repo-list ul > li",
      'ul[data-view-component="true"] > li.public, ul[data-view-component="true"] > li.private'
    ],
    link: ['a[itemprop="name codeRepository"]', "h3 a", "h2 a"],
    topic: ["a.topic-tag", 'a[data-ga-click*="topic"]']
  };

  const pick = (sels, root = document) => {
    for (const s of sels) {
      const el = root.querySelector(s);
      if (el) return el;
    }
    return null;
  };
  const pickAll = (sels, root = document) => {
    for (const s of sels) {
      const els = root.querySelectorAll(s);
      if (els.length) return [...els];
    }
    return [];
  };
  const esc = (s) =>
    String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

  // ------------------------------------------------------------------ page ---

  const pageUser = () =>
    document.querySelector('meta[name="user-login"]')?.getAttribute("content")?.trim() || null;

  const apiBase = () => {
    const base = globalThis.SHELF_CONFIG?.API_BASE;
    return typeof base === "string" && base.startsWith("https://") && !base.includes("REPLACE_WITH_")
      ? base.replace(/\/+$/, "")
      : null;
  };

  function isOwnerView() {
    if (!state.owner) return false;
    const viewer = state.auth?.login || pageUser();
    return Boolean(viewer && viewer.toLowerCase() === state.owner.toLowerCase());
  }

  function canPublish() {
    return Boolean(
      apiBase() &&
        state.auth?.token &&
        state.auth?.login &&
        state.owner &&
        state.auth.login.toLowerCase() === state.owner.toLowerCase()
    );
  }

  function sendBg(msg) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(msg, (res) => {
          if (chrome.runtime.lastError) resolve({ ok: false, error: chrome.runtime.lastError.message });
          else resolve(res || { ok: false });
        });
      } catch (err) {
        resolve({ ok: false, error: err.message });
      }
    });
  }

  function profileOwner() {
    const m = location.pathname.match(/^\/([^/]+)\/?$/);
    if (!m) return null;
    const tab = new URLSearchParams(location.search).get("tab");
    return tab === "repositories" ? decodeURIComponent(m[1]) : null;
  }

  function readRepos() {
    return pickAll(SEL.items)
      .map((li, idx) => {
        const a = pick(SEL.link, li);
        if (!a) return null;
        const path = new URL(a.href, location.origin).pathname.replace(/^\//, "");
        const name = path.split("/")[1] || path;
        const text = li.textContent || "";
        const timeEl = li.querySelector("relative-time[datetime]");
        const updatedAt = timeEl ? Date.parse(timeEl.getAttribute("datetime") || "") || 0 : 0;
        return {
          name,
          lower: name.toLowerCase(),
          idx,
          updatedAt,
          topics: pickAll(SEL.topic, li).map((t) => t.textContent.trim()),
          isPrivate: li.classList.contains("private") || /\bPrivate\b/.test(text),
          el: li
        };
      })
      .filter(Boolean);
  }

  // Authoritative topics & push timestamps, because the page's tags are capped at seven per repo.
  async function loadTopics(owner, fresh = false) {
    const key = `shelf:repos:${owner}`;
    if (!fresh) {
      try {
        const hit = JSON.parse(sessionStorage.getItem(key) || "null");
        if (hit && Date.now() - hit.at < CACHE_MS) return hit.map;
      } catch {
        /* private windows can throw; fetch instead */
      }
    }
    const map = {};
    try {
      for (let page = 1; page <= 4; page++) {
        // `type=owner`, not `type=all`: `all` adds repos the user only
        // collaborates on, and a fork shares its upstream's name, so the
        // second entry would overwrite the first and lose its topics.
        const res = await fetch(
          `https://api.github.com/users/${encodeURIComponent(owner)}/repos` +
            `?per_page=100&page=${page}&type=owner`,
          { headers: { Accept: "application/vnd.github+json" }, cache: "no-cache" }
        );
        if (!res.ok) return null;
        const batch = await res.json();
        if (!Array.isArray(batch)) return null;
        for (const r of batch) {
          if (String(r.owner?.login || "").toLowerCase() !== owner.toLowerCase()) continue;
          map[String(r.name).toLowerCase()] = {
            topics: (r.topics || []).map(String),
            updatedAt: Date.parse(r.pushed_at || r.updated_at || "") || 0
          };
        }
        if (batch.length < 100) break;
      }
    } catch {
      return null;
    }
    try {
      sessionStorage.setItem(key, JSON.stringify({ at: Date.now(), map }));
    } catch {
      /* not worth failing over */
    }
    return map;
  }

  function applyRepoMeta(repos, metaMap) {
    if (!metaMap) return;
    repos.forEach((r) => {
      const m = metaMap[r.lower];
      if (!m) return;
      if (Array.isArray(m)) {
        r.topics = m;
        return;
      }
      if (Array.isArray(m.topics)) r.topics = m.topics;
      if (m.updatedAt > r.updatedAt) r.updatedAt = m.updatedAt;
    });
  }

  const PREFS_KEY = "shelf:prefs";
  const SORT_MODES = ["recent", "name", "custom"];
  const DEFAULT_PREFS = { maxVisible: 5, sortMode: "recent" };

  function clampMaxVisible(n) {
    const num = Number(n);
    if (!Number.isFinite(num)) return DEFAULT_PREFS.maxVisible;
    return Math.max(1, Math.min(50, Math.round(num)));
  }

  function normalizeSortMode(mode, legacySortFolders) {
    if (SORT_MODES.includes(mode)) return mode;
    if (typeof legacySortFolders === "boolean") return legacySortFolders ? "recent" : "custom";
    return DEFAULT_PREFS.sortMode;
  }

  async function loadPrefs() {
    try {
      const got = await chrome.storage.local.get(PREFS_KEY);
      const p = got[PREFS_KEY] || {};
      return {
        maxVisible: clampMaxVisible(p.maxVisible),
        sortMode: normalizeSortMode(p.sortMode, p.sortFolders)
      };
    } catch {
      return { ...DEFAULT_PREFS };
    }
  }

  async function savePrefs() {
    try {
      await chrome.storage.local.set({
        [PREFS_KEY]: { maxVisible: state.maxVisible, sortMode: state.sortMode }
      });
    } catch {
      /* ignore storage errors */
    }
  }

  const sortByRecent = (list) =>
    [...list].sort((a, b) => b.updatedAt - a.updatedAt || a.idx - b.idx);

  function sortRepos(list) {
    if (state.sortMode === "recent") return sortByRecent(list);
    if (state.sortMode === "name") {
      return [...list].sort((a, b) => a.lower.localeCompare(b.lower) || a.idx - b.idx);
    }
    return [...list].sort((a, b) => a.idx - b.idx);
  }

  function orderedFolders(query = "") {
    const q = query.trim().toLowerCase();
    const mapped = state.folders.map((fo, i) => {
      const items = members(i);
      const raw = q ? items.filter((r) => r.lower.includes(q)) : items;
      const filtered = sortRepos(raw);
      const latestUpdate = filtered.reduce((max, r) => (r.updatedAt > max ? r.updatedAt : max), 0);
      return { fo, i, key: `folder:${fo.name}`, name: fo.name, filtered, latestUpdate };
    });
    if (state.sortMode === "recent") {
      mapped.sort((a, b) => b.latestUpdate - a.latestUpdate || a.i - b.i);
    } else if (state.sortMode === "name") {
      mapped.sort((a, b) => a.name.localeCompare(b.name) || a.i - b.i);
    }
    return mapped;
  }

  function moveFolder(fromIdx, toIdx) {
    if (
      fromIdx === toIdx ||
      fromIdx < 0 ||
      toIdx < 0 ||
      fromIdx >= state.folders.length ||
      toIdx >= state.folders.length
    ) {
      return;
    }
    const activeName = isFolderId(state.active) ? state.folders[Number(state.active)]?.name : null;
    const [moved] = state.folders.splice(fromIdx, 1);
    state.folders.splice(toIdx, 0, moved);
    if (activeName) {
      const nextIdx = state.folders.findIndex((f) => f.name === activeName);
      state.active = nextIdx >= 0 ? String(nextIdx) : "all";
    }
    // Optimistic instant update so reordering never lags behind network saves.
    const prevFlash = state.flash;
    render();
    applyFilter(true);
    saveFolders().then(() => {
      if (state.flash !== prevFlash) render();
    });
  }

  function applyScrollCap(el, itemCount, rowHeight, gap = 0) {
    if (!el) return;
    if (itemCount > state.maxVisible) {
      el.classList.add("is-scroll");
      const cap = state.maxVisible * rowHeight + Math.max(0, state.maxVisible - 1) * gap;
      el.style.maxHeight = `${cap}px`;
    } else {
      el.classList.remove("is-scroll");
      el.style.removeProperty("max-height");
    }
  }

  // -------------------------------------------------------------- storage ---

  const storeKey = (owner) => `shelf:folders:${owner.toLowerCase()}`;

  const clean = (f) =>
    f && typeof f.name === "string"
      ? {
          name: f.name,
          add: Array.isArray(f.add) ? f.add.map(String) : [],
          exclude: Array.isArray(f.exclude) ? f.exclude.map(String) : []
        }
      : null;

  async function loadLocalFolders(owner) {
    try {
      // Drafts from earlier versions are dropped so nothing old resurfaces.
      chrome.storage.local.remove(`shelf:draft:${owner.toLowerCase()}`).catch(() => {});
      const got = await chrome.storage.local.get(storeKey(owner));
      const v = got[storeKey(owner)];
      return Array.isArray(v) ? v.map(clean).filter(Boolean) : [];
    } catch {
      return [];
    }
  }

  async function loadRemoteFolders(owner) {
    const base = apiBase();
    if (!base) return null;
    try {
      const res = await fetch(`${base}/folders/${encodeURIComponent(owner)}`, {
        cache: "no-cache",
      });
      if (!res.ok) return null;
      const data = await res.json();
      return {
        folders: Array.isArray(data?.folders) ? data.folders.map(clean).filter(Boolean) : [],
        maxVisible:
          data?.maxVisible !== undefined ? clampMaxVisible(data.maxVisible) : null
      };
    } catch {
      return null;
    }
  }

  async function loadFolders(owner, isOwner) {
    const remote = await loadRemoteFolders(owner);
    if (!isOwner) {
      return {
        folders: remote?.folders || [],
        maxVisible: remote?.maxVisible ?? null
      };
    }
    const local = await loadLocalFolders(owner);
    if (remote && remote.folders.length > 0) {
      try {
        await chrome.storage.local.set({ [storeKey(owner)]: remote.folders });
      } catch {
        /* ignore local cache write errors */
      }
      return remote;
    }
    return {
      folders: local,
      maxVisible: remote?.maxVisible ?? null
    };
  }

  async function publishFolders() {
    const base = apiBase();
    if (!base || !canPublish()) return { ok: false, skipped: true };
    try {
      const res = await fetch(`${base}/folders/${encodeURIComponent(state.owner)}`, {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${state.auth.token}`,
        },
        body: JSON.stringify({ folders: state.folders, maxVisible: state.maxVisible }),
      });
      if (res.status === 401) {
        state.auth = null;
        await sendBg({ type: "SHELF_LOGOUT" });
        return { ok: false, error: "GitHub session expired — sign in again to publish." };
      }
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        return { ok: false, error: data.error || "Failed to publish folders." };
      }
      return { ok: true };
    } catch {
      return { ok: false, error: "Could not reach the Repo Shelf server." };
    }
  }

  async function saveFolders() {
    try {
      await chrome.storage.local.set({ [storeKey(state.owner)]: state.folders });
    } catch {
      state.flash = "Couldn't save to extension storage. Your change will be lost on reload.";
      return;
    }
    if (canPublish()) {
      const pub = await publishFolders();
      if (!pub.ok && !pub.skipped) {
        state.flash = pub.error;
      }
    }
  }

  // ------------------------------------------------------------- folders ---

  function validateName(raw) {
    const name = raw.trim();
    if (!name) return { error: "" };
    if (name.length > NAME_MAX)
      return { error: `Keep it to ${NAME_MAX} characters — the same limit GitHub puts on topics.` };
    if (!NAME_RE.test(name)) {
      const suggestion = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
      return {
        error:
          "Use lowercase letters and numbers joined by single hyphens" +
          (suggestion && NAME_RE.test(suggestion) ? ` — try "${suggestion}"` : "") +
          ". The name is matched exactly against repo topics, which GitHub keeps lowercase."
      };
    }
    if (state.folders.some((f) => f.name === name)) return { error: `"${name}" already exists.` };
    return { name };
  }

  const byTopic = (f, r) => r.topics.includes(f.name);
  const listed = (list, r) => list.some((n) => n.toLowerCase() === r.lower);
  const isMember = (f, r) => !listed(f.exclude, r) && (byTopic(f, r) || listed(f.add, r));

  const members = (i) => state.repos.filter((r) => isMember(state.folders[i], r));
  const unsorted = () => state.repos.filter((r) => !state.folders.some((f) => isMember(f, r)));
  const isFolderId = (id) => /^\d+$/.test(id);

  function listFor(id) {
    if (id === "all") return state.repos;
    if (id === "unsorted") return unsorted();
    return members(Number(id));
  }

  function editingFolder() {
    return state.editing && isFolderId(state.active) ? state.folders[Number(state.active)] : null;
  }

  function exportConfig() {
    // Same shape generate_projects.py reads: the folder's name doubles as its tag.
    return {
      owner: state.owner,
      maxVisible: state.maxVisible,
      folders: state.folders.map((f) => {
        const o = { name: f.name, tags: [f.name] };
        if (f.add.length) o.repos = [...f.add];
        if (f.exclude.length) o.exclude = [...f.exclude];
        return o;
      })
    };
  }

  // Topics are read once and briefly cached, so a topic added on GitHub after
  // the page loaded isn't seen until they are fetched again. Sync does that.
  async function syncTopics() {
    const map = await loadTopics(state.owner, true);
    if (!map) {
      state.degraded = true;
      return false;
    }
    applyRepoMeta(state.repos, map);
    state.degraded = false;
    return true;
  }

  // ------------------------------------------------------------------- ui ---

  let state = {
    owner: null,
    auth: null,
    repos: [],
    folders: [],
    active: "all",
    editing: false,
    search: "",
    newName: "",
    degraded: false,
    flash: "",
    error: "",
    syncing: false,
    loggingIn: false,
    expanded: new Set(),
    maxVisible: DEFAULT_PREFS.maxVisible,
    sortMode: DEFAULT_PREFS.sortMode
  };

  const ICON_GRIP =
    '<svg viewBox="0 0 16 16" width="12" height="12" fill="currentColor" aria-hidden="true">' +
    '<path d="M10 13a1 1 0 1 1 0-2 1 1 0 0 1 0 2Zm0-4a1 1 0 1 1 0-2 1 1 0 0 1 0 2Zm-4 4a1 1 0 1 1 0-2 1 1 0 0 1 0 2Zm5-9a1 1 0 1 1-2 0 1 1 0 0 1 2 0ZM7 8a1 1 0 1 1-2 0 1 1 0 0 1 2 0ZM6 5a1 1 0 1 1 0-2 1 1 0 0 1 0 2Z"/></svg>';

  const ICON_CHEVRON =
    '<svg class="shelf-chevron" viewBox="0 0 16 16" width="16" height="16" fill="currentColor" aria-hidden="true">' +
    '<path d="M6.22 3.22a.75.75 0 0 1 1.06 0l4.25 4.25a.75.75 0 0 1 0 1.06l-4.25 4.25a.751.751 0 0 1-1.042-.018.751.751 0 0 1-.018-1.042L9.94 8 6.22 4.28a.75.75 0 0 1 0-1.06Z"/></svg>';
  const ICON_FOLDER_CLOSED =
    '<svg class="shelf-dir" viewBox="0 0 16 16" width="16" height="16" fill="currentColor" aria-hidden="true">' +
    '<path d="M1.75 1A1.75 1.75 0 0 0 0 2.75v10.5C0 14.216.784 15 1.75 15h12.5A1.75 1.75 0 0 0 16 13.25v-8.5A1.75 1.75 0 0 0 14.25 3H7.5a.25.25 0 0 1-.2-.1l-.9-1.2C6.07 1.26 5.55 1 5 1H1.75Z"/></svg>';
  const ICON_FOLDER_OPEN =
    '<svg class="shelf-dir" viewBox="0 0 16 16" width="16" height="16" fill="currentColor" aria-hidden="true">' +
    '<path d="M.513 1.513A1.75 1.75 0 0 1 1.75 1h3.5c.55 0 1.07.26 1.4.7l.9 1.2a.25.25 0 0 0 .2.1H13a1 1 0 0 1 1 1v.5H2.75a.75.75 0 0 0 0 1.5h11.978a1 1 0 0 1 .994 1.117L15 13.25A1.75 1.75 0 0 1 13.25 15H1.75A1.75 1.75 0 0 1 0 13.25V2.75c0-.464.184-.91.513-1.237Z"/></svg>';

  // Render collapsible folder rows below the top bar when browsing "All repositories".
  // Original repo <li> nodes stay intact inside the hidden <ul> so edit mode,
  // single-folder filtering, and multi-folder membership all keep working cleanly.
  function renderFolderTree() {
    const ul = state.repos[0]?.el.parentElement;
    if (!ul) return;

    const showTree = !state.editing && state.active === "all" && state.folders.length > 0;
    const existing = document.getElementById("shelf-tree");

    if (!showTree) {
      existing?.remove();
      ul.style.removeProperty("display");
      return;
    }

    ul.style.setProperty("display", "none", "important");

    let tree = existing;
    if (!tree) {
      tree = document.createElement("div");
      tree.id = "shelf-tree";
      ul.parentElement.insertBefore(tree, ul);
    }

    const q = state.search.trim().toLowerCase();
    const visibleGroups = orderedFolders(q).filter((g) => !q || g.filtered.length > 0);
    const rawLoose = q ? unsorted().filter((r) => r.lower.includes(q)) : unsorted();
    const looseRepos = sortRepos(rawLoose);

    tree.innerHTML = "";

    if (!visibleGroups.length && !looseRepos.length) {
      const empty = document.createElement("p");
      empty.className = "shelf-tree-empty";
      empty.textContent = "No matching repositories.";
      tree.appendChild(empty);
      return;
    }

    if (visibleGroups.length) {
      const scrollWrap = document.createElement("div");
      scrollWrap.className = "shelf-folders-scroll";

      visibleGroups.forEach((g) => {
        const isOpen = Boolean(q) || state.expanded.has(g.key);
        const privCount = g.filtered.filter((r) => r.isPrivate).length;
        const lockHtml = privCount
          ? `<i title="${privCount} private — invisible to anyone else">${privCount}🔒</i>`
          : "";

        const section = document.createElement("section");
        section.className = `shelf-folder${isOpen ? " is-open" : ""}`;

        const head = document.createElement("button");
        head.type = "button";
        head.className = "shelf-folder-head";
        head.setAttribute("aria-expanded", String(isOpen));
        head.innerHTML =
          ICON_CHEVRON +
          (isOpen ? ICON_FOLDER_OPEN : ICON_FOLDER_CLOSED) +
          `<span class="shelf-folder-name">${esc(g.name)}</span>` +
          `<span class="shelf-folder-count">${lockHtml}${g.filtered.length}</span>`;

        head.addEventListener("click", () => {
          if (state.expanded.has(g.key)) state.expanded.delete(g.key);
          else state.expanded.add(g.key);
          renderFolderTree();
        });

        section.appendChild(head);

        if (isOpen) {
          const body = document.createElement("div");
          body.className = "shelf-folder-body";
          if (!g.filtered.length) {
            const msg = document.createElement("p");
            msg.className = "shelf-folder-empty";
            msg.textContent = "No repositories in this folder.";
            body.appendChild(msg);
          } else {
            const list = document.createElement("ul");
            list.className = "shelf-folder-list";
            g.filtered.forEach((r) => {
              const clone = r.el.cloneNode(true);
              clone.querySelector(".shelf-tick")?.remove();
              clone.style.removeProperty("display");
              list.appendChild(clone);
            });
            body.appendChild(list);
          }
          section.appendChild(body);
        }

        scrollWrap.appendChild(section);
      });

      tree.appendChild(scrollWrap);

      const firstHead = scrollWrap.querySelector(".shelf-folder-head");
      const rowH = (firstHead ? firstHead.offsetHeight : 42) + 2;
      applyScrollCap(scrollWrap, visibleGroups.length, rowH, 8);
    }

    if (looseRepos.length) {
      const looseList = document.createElement("ul");
      looseList.className = "shelf-loose-list";
      looseRepos.forEach((r) => {
        const clone = r.el.cloneNode(true);
        clone.querySelector(".shelf-tick")?.remove();
        clone.style.removeProperty("display");
        looseList.appendChild(clone);
      });
      tree.appendChild(looseList);
    }
  }

  // While a folder is being edited every repo is listed, because the ticks
  // live on the rows and a new folder has no members to show. Browsing shows
  // only the folder's members.
  function applyFilter(rearrange) {
    const f = editingFolder();
    const keep = new Set((f ? state.repos : listFor(state.active)).map((r) => r.lower));
    const q = state.search.trim().toLowerCase();
    state.repos.forEach((r) => {
      const show = keep.has(r.lower) && (!q || r.lower.includes(q));
      // An important inline rule: the rows carry Primer's d-flex, which is
      // `display:flex !important`, and a plain inline display loses to it.
      if (show) r.el.style.removeProperty("display");
      else r.el.style.setProperty("display", "none", "important");
    });
    if (rearrange) arrange(f);
    renderRowControls();
    renderFolderTree();
  }

  // Members of the folder being edited go to the top so they are quick to
  // untick. Done when a folder is opened rather than on every tick, so a row
  // never jumps away from under the pointer. Original order otherwise.
  function arrange(f) {
    const ul = state.repos[0]?.el.parentElement;
    if (!ul) return;
    const ordered = sortRepos(state.repos);
    const list = f
      ? [...ordered.filter((r) => isMember(f, r)), ...ordered.filter((r) => !isMember(f, r))]
      : ordered;
    list.forEach((r) => ul.appendChild(r.el));
  }

  function renderRowControls() {
    const f = editingFolder();
    state.repos.forEach((r) => {
      r.el.querySelector(".shelf-tick")?.remove();
      if (!f) return;

      const auto = byTopic(f, r);
      const checked = isMember(f, r);
      const label = document.createElement("label");
      label.className = "shelf-tick";
      label.title = checked
        ? auto
          ? `In ${f.name} because the repo has the "${f.name}" topic — untick to keep it out`
          : `Remove from ${f.name}`
        : auto
        ? `Put back into ${f.name}`
        : `Add to ${f.name}`;
      label.innerHTML =
        `<input type="checkbox"${checked ? " checked" : ""}><span>${esc(f.name)}</span>` +
        (auto ? `<em class="shelf-auto">topic</em>` : "");

      label.querySelector("input").addEventListener("change", async (e) => {
        const without = (list) => list.filter((n) => n.toLowerCase() !== r.lower);
        f.add = without(f.add);
        f.exclude = without(f.exclude);
        if (e.target.checked) {
          if (!auto) f.add.push(r.name);
        } else if (auto) {
          f.exclude.push(r.name);
        }
        await saveFolders();
        render();
        applyFilter(false);
      });

      (r.el.querySelector("h3")?.parentElement || r.el).appendChild(label);
    });
  }

  function render() {
    let side = document.getElementById("shelf-side");
    if (!side) {
      const anchor = pick(SEL.list);
      if (!anchor) return;
      side = document.createElement("aside");
      side.id = "shelf-side";
      anchor.parentElement.insertBefore(side, anchor);
    }

    const ownerView = isOwnerView();
    const canReorder = ownerView && state.sortMode === "custom";
    const lock = (list) => {
      const p = list.filter((r) => r.isPrivate).length;
      return p ? `<i title="${p} private — invisible to anyone else">${p}🔒</i>` : "";
    };
    const row = (id, label, list, deletable) => {
      const reorderable = deletable && canReorder;
      return `
      <li${reorderable ? ` class="is-reorderable" data-folder-idx="${id}"` : ""}>
        ${
          reorderable
            ? `<span class="shelf-grip" role="button" tabindex="0" data-grip="${id}" title="Drag to reorder (or press ↑/↓)" aria-label="Reorder ${esc(
                label
              )}">${ICON_GRIP}</span>`
            : ""
        }
        <button class="shelf-item${state.active === id ? " is-active" : ""}" data-id="${id}">
          <span>${esc(label)}</span><em>${lock(list)}${list.length}</em>
        </button>
        ${
          deletable && state.editing
            ? `<button class="shelf-x" data-del="${id}" title="Delete this folder">×</button>`
            : ""
        }
      </li>`;
    };

    const f = editingFolder();
    const configured = Boolean(apiBase());
    const published = canPublish();
    const sortedFolders = orderedFolders();
    const sortLabel =
      state.sortMode === "recent" ? "recent" : state.sortMode === "name" ? "name" : "custom";

    side.innerHTML = `
      <div class="shelf-head">
        <span>Folders${ownerView ? "" : ` <small class="shelf-owner">by @${esc(state.owner)}</small>`}</span>
        <span class="shelf-btns">
          <button class="shelf-mode is-on" data-sort title="Folder sorting: ${sortLabel} — click to cycle (recent → name → custom)">sort: ${sortLabel}</button>
          <button class="shelf-mode" data-sync title="Fetch repo topics again, so newly added topics are matched"${
            state.syncing ? " disabled" : ""
          }>${state.syncing ? "syncing…" : "sync"}</button>
          ${ownerView ? `<button class="shelf-mode" data-mode>${state.editing ? "done" : "edit"}</button>` : ""}
        </span>
      </div>
      <input class="shelf-search" type="search" placeholder="Search repositories…"
             value="${esc(state.search)}" aria-label="Search repositories">
      <ul class="shelf-list">
        ${row("all", "All repositories", state.repos, false)}
      </ul>
      ${
        sortedFolders.length
          ? `<ul class="shelf-list shelf-list-folders">
               ${sortedFolders.map(({ fo, i }) => row(String(i), fo.name, members(i), true)).join("")}
             </ul>`
          : ""
      }
      <ul class="shelf-list">
        ${row("unsorted", "Unsorted", unsorted(), false)}
      </ul>
      ${
        state.folders.length
          ? ""
          : `<p class="shelf-empty">${
              ownerView
                ? `No folders yet.${state.editing ? "" : " Click <b>edit</b> to make one."}`
                : `@${esc(state.owner)} hasn't published any folders yet.`
            }</p>`
      }
      ${
        ownerView && state.editing
          ? `<form class="shelf-new">
               <input placeholder="folder-name" maxlength="${NAME_MAX}" value="${esc(state.newName)}"
                      spellcheck="false" autocapitalize="off" autocomplete="off" aria-label="New folder name">
               <button>Add</button>
             </form>
             ${state.error ? `<p class="shelf-err">${esc(state.error)}</p>` : ""}
             <div class="shelf-prefs">
               <label class="shelf-pref">
                 <span>Visible folders</span>
                 <input type="number" data-max-visible min="1" max="50" value="${state.maxVisible}"
                        aria-label="Visible folders before scrolling">
               </label>
               <div class="shelf-sort-radios" role="radiogroup" aria-label="Sort folders by">
                 <span class="shelf-sort-label">Sort:</span>
                 <label class="shelf-pref">
                   <input type="radio" name="shelf-sort-mode" value="name"${
                     state.sortMode === "name" ? " checked" : ""
                   }>
                   <span>Name</span>
                 </label>
                 <label class="shelf-pref">
                   <input type="radio" name="shelf-sort-mode" value="recent"${
                     state.sortMode === "recent" ? " checked" : ""
                   }>
                   <span>Recent update</span>
                 </label>
                 <label class="shelf-pref">
                   <input type="radio" name="shelf-sort-mode" value="custom"${
                     state.sortMode === "custom" ? " checked" : ""
                   }>
                   <span>Custom</span>
                 </label>
               </div>
             </div>
             <p class="shelf-note">${
               f
                 ? `Every repository is listed, those in <b>${esc(f.name)}</b> first. ` +
                   `Repos tagged <code>${esc(f.name)}</code> join on their own — untick to keep one out.`
                 : state.sortMode === "custom"
                 ? "Drag the <b>⋮⋮</b> handle beside any folder above to set your custom order."
                 : "Names match repo topics exactly, so use lowercase and hyphens, " +
                   "like <code>sih-2026</code>. Pick a folder to tick repos into it."
             }</p>
             <div class="shelf-actions">
               ${state.folders.length ? `<button data-copy>Copy config</button>` : ""}
               ${
                 configured
                   ? published
                     ? `<button data-logout title="Signed in as @${esc(state.auth.login)}">Sign out (@${esc(
                         state.auth.login
                       )})</button>`
                     : `<button data-login${state.loggingIn ? " disabled" : ""}>${
                         state.loggingIn ? "Signing in…" : "Sign in to publish"
                       }</button>`
                   : ""
               }
             </div>
             ${
               configured && !published
                 ? `<p class="shelf-note">Saved locally. Sign in with GitHub so others using Repo Shelf can see your folders.</p>`
                 : ""
             }`
          : state.degraded
          ? `<p class="shelf-note">GitHub's API didn't answer, so topic matching uses the tags on this page, which GitHub caps at seven per repo.</p>`
          : ""
      }
      ${state.flash ? `<p class="shelf-flash">${esc(state.flash)}</p>` : ""}`;

    const folderListEl = side.querySelector(".shelf-list-folders");
    if (folderListEl) {
      const firstRow = folderListEl.querySelector("li");
      const rowH = firstRow ? firstRow.offsetHeight : 28;
      applyScrollCap(folderListEl, sortedFolders.length, rowH, 0);

      if (canReorder) {
        const rows = [...folderListEl.querySelectorAll("li.is-reorderable")];
        const clearDrop = () =>
          rows.forEach((el) => el.classList.remove("is-drop-before", "is-drop-after"));

        rows.forEach((li) => {
          const idx = Number(li.dataset.folderIdx);
          const grip = li.querySelector(".shelf-grip");
          if (!grip) return;

          grip.addEventListener("pointerdown", (downEvt) => {
            if (downEvt.button !== 0) return;
            downEvt.preventDefault();
            downEvt.stopPropagation();

            const startY = downEvt.clientY;
            const startScroll = folderListEl.scrollTop;
            let dropTo = idx;
            let scrollTimer = null;
            let lastY = startY;

            li.classList.add("is-dragging");
            document.body.classList.add("shelf-reordering");
            try {
              grip.setPointerCapture(downEvt.pointerId);
            } catch {
              /* ignore capture failures */
            }

            const updatePosition = (clientY) => {
              lastY = clientY;
              const dy = clientY - startY + (folderListEl.scrollTop - startScroll);
              li.style.transform = `translateY(${dy}px)`;

              clearDrop();
              // Compute insertion index directly from row midpoints (no dragleave flicker).
              let insertAt = rows.length;
              for (let r = 0; r < rows.length; r++) {
                if (rows[r] === li) continue;
                const rect = rows[r].getBoundingClientRect();
                if (clientY < rect.top + rect.height / 2) {
                  insertAt = r;
                  break;
                }
              }

              let targetIdx = insertAt;
              if (idx < targetIdx) targetIdx -= 1;
              dropTo = targetIdx;

              if (dropTo !== idx) {
                if (insertAt < rows.length) {
                  const targetRow = rows[insertAt];
                  if (targetRow !== li) targetRow.classList.add("is-drop-before");
                } else {
                  const lastOther = [...rows].reverse().find((r) => r !== li);
                  lastOther?.classList.add("is-drop-after");
                }
              }
            };

            const tickScroll = () => {
              if (!folderListEl.classList.contains("is-scroll")) return;
              const box = folderListEl.getBoundingClientRect();
              const edge = 28;
              let delta = 0;
              if (lastY < box.top + edge) delta = -6;
              else if (lastY > box.bottom - edge) delta = 6;
              if (delta) {
                folderListEl.scrollTop += delta;
                updatePosition(lastY);
              }
            };

            const onMove = (e) => {
              updatePosition(e.clientY);
              if (!scrollTimer && folderListEl.classList.contains("is-scroll")) {
                scrollTimer = setInterval(tickScroll, 16);
              }
            };

            const finish = () => {
              if (scrollTimer) {
                clearInterval(scrollTimer);
                scrollTimer = null;
              }
              grip.removeEventListener("pointermove", onMove);
              grip.removeEventListener("pointerup", finish);
              grip.removeEventListener("pointercancel", finish);
              li.classList.remove("is-dragging");
              li.style.removeProperty("transform");
              document.body.classList.remove("shelf-reordering");
              clearDrop();
              try {
                if (grip.hasPointerCapture(downEvt.pointerId)) {
                  grip.releasePointerCapture(downEvt.pointerId);
                }
              } catch {
                /* ignore release failures */
              }
              if (dropTo !== idx) {
                moveFolder(idx, dropTo);
              }
            };

            grip.addEventListener("pointermove", onMove);
            grip.addEventListener("pointerup", finish);
            grip.addEventListener("pointercancel", finish);
          });

          grip.addEventListener("keydown", (e) => {
            if (e.key === "ArrowUp" && idx > 0) {
              e.preventDefault();
              moveFolder(idx, idx - 1);
              side.querySelector(`[data-grip="${idx - 1}"]`)?.focus();
            } else if (e.key === "ArrowDown" && idx < state.folders.length - 1) {
              e.preventDefault();
              moveFolder(idx, idx + 1);
              side.querySelector(`[data-grip="${idx + 1}"]`)?.focus();
            }
          });
        });
      }
    }

    side.querySelector("[data-sort]").addEventListener("click", async () => {
      const next = SORT_MODES[(SORT_MODES.indexOf(state.sortMode) + 1) % SORT_MODES.length];
      state.sortMode = next;
      await savePrefs();
      render();
      applyFilter(true);
    });

    side.querySelectorAll('input[name="shelf-sort-mode"]').forEach((radio) =>
      radio.addEventListener("change", async (e) => {
        if (!e.target.checked) return;
        state.sortMode = normalizeSortMode(e.target.value);
        await savePrefs();
        render();
        applyFilter(true);
      })
    );

    side.querySelector("[data-max-visible]")?.addEventListener("change", async (e) => {
      const next = clampMaxVisible(e.target.value);
      state.maxVisible = next;
      e.target.value = String(next);
      const prevFlash = state.flash;
      render();
      applyFilter(false);
      await savePrefs();
      if (canPublish()) {
        const pub = await publishFolders();
        if (!pub.ok && !pub.skipped) {
          state.flash = pub.error;
          if (state.flash !== prevFlash) render();
        }
      }
    });

    side.querySelectorAll(".shelf-item").forEach((b) =>
      b.addEventListener("click", () => {
        state.active = b.dataset.id;
        state.flash = "";
        render();
        applyFilter(true);
      })
    );

    side.querySelector("[data-sync]").addEventListener("click", async () => {
      state.syncing = true;
      state.flash = "";
      render();
      const ok = await syncTopics();
      state.syncing = false;
      const matched = state.folders.reduce((n, _, i) => n + members(i).length, 0);
      state.flash = ok
        ? `Synced. ${matched} folder placement${matched === 1 ? "" : "s"} across ${state.folders.length} folder${
            state.folders.length === 1 ? "" : "s"
          }.`
        : "GitHub's API didn't answer — try again in a minute.";
      render();
      applyFilter(true);
    });

    side.querySelector("[data-mode]")?.addEventListener("click", () => {
      state.editing = !state.editing;
      state.error = "";
      state.flash = "";
      render();
      applyFilter(true);
    });

    side.querySelector("[data-login]")?.addEventListener("click", async () => {
      state.loggingIn = true;
      state.flash = "";
      render();
      const res = await sendBg({ type: "SHELF_LOGIN" });
      state.loggingIn = false;
      if (!res.ok || !res.auth) {
        state.flash = res.error || "GitHub sign-in failed.";
        render();
        return;
      }
      state.auth = res.auth;
      if (canPublish()) {
        const pub = await publishFolders();
        state.flash = pub.ok ? `Signed in as @${res.auth.login} and published.` : pub.error;
      } else {
        state.flash = `Signed in as @${res.auth.login} (only @${state.owner} can publish here).`;
      }
      render();
    });

    side.querySelector("[data-logout]")?.addEventListener("click", async () => {
      await sendBg({ type: "SHELF_LOGOUT" });
      state.auth = null;
      state.flash = "Signed out.";
      render();
    });

    side.querySelector(".shelf-search").addEventListener("input", (e) => {
      state.search = e.target.value;
      applyFilter(false);
    });

    side.querySelectorAll(".shelf-x").forEach((b) =>
      b.addEventListener("click", async () => {
        const i = Number(b.dataset.del);
        const name = state.folders[i]?.name;
        if (!name || !confirm(`Delete the folder "${name}"? Repos keep their topics.`)) return;
        state.folders.splice(i, 1);
        state.active = "all";
        await saveFolders();
        render();
        applyFilter(true);
      })
    );

    const form = side.querySelector(".shelf-new");
    if (form) {
      const input = form.querySelector("input");
      input.addEventListener("input", () => {
        state.newName = input.value;
      });
      form.addEventListener("submit", async (e) => {
        e.preventDefault();
        const v = validateName(input.value);
        if (!v.name) {
          state.error = v.error;
          state.newName = input.value;
          render();
          side.querySelector(".shelf-new input")?.focus();
          return;
        }
        state.folders.push({ name: v.name, add: [], exclude: [] });
        state.active = String(state.folders.length - 1);
        state.error = "";
        state.newName = "";
        await saveFolders();
        await syncTopics();
        render();
        applyFilter(true);
      });
    }

    side.querySelector("[data-copy]")?.addEventListener("click", async () => {
      const json = JSON.stringify(exportConfig(), null, 2) + "\n";
      try {
        await navigator.clipboard.writeText(json);
        state.flash = "Copied as shelf.config.json.";
      } catch {
        console.log(json);
        state.flash = "Clipboard blocked — the config is in the console.";
      }
      render();
    });
  }

  // ----------------------------------------------------------------- boot ---

  let booting = false;

  async function boot() {
    const owner = profileOwner();
    if (!owner) {
      document.getElementById("shelf-side")?.remove();
      document.getElementById("shelf-tree")?.remove();
      return;
    }
    if (booting) return;
    booting = true;
    try {
      const repos = readRepos();
      if (!repos.length) return;

      const authRes = await sendBg({ type: "SHELF_GET_AUTH" });
      const auth = authRes.ok ? authRes.auth : null;
      const viewer = auth?.login || pageUser();
      const isOwner = Boolean(viewer && viewer.toLowerCase() === owner.toLowerCase());

      const [topicMap, loaded, prefs] = await Promise.all([
        loadTopics(owner),
        loadFolders(owner, isOwner),
        loadPrefs()
      ]);
      applyRepoMeta(repos, topicMap);

      const same = state.owner === owner;
      const effectiveMaxVisible =
        loaded.maxVisible !== null ? loaded.maxVisible : isOwner ? prefs.maxVisible : DEFAULT_PREFS.maxVisible;
      state = {
        ...state,
        owner,
        auth,
        repos,
        folders: loaded.folders,
        maxVisible: effectiveMaxVisible,
        sortMode: prefs.sortMode,
        degraded: !topicMap,
        editing: isOwner && same ? state.editing : false,
        active: same ? state.active : "all",
        search: same ? state.search : "",
        expanded: same ? state.expanded : new Set(),
        flash: "",
        error: ""
      };
      if (isFolderId(state.active) && !state.folders[Number(state.active)]) state.active = "all";

      render();
      applyFilter(true);
    } finally {
      booting = false;
    }
  }

  // Keep every open tab in step when folders change in one of them.
  try {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== "local" || !state.owner) return;
      const c = changes[storeKey(state.owner)];
      if (!c) return;
      const next = (Array.isArray(c.newValue) ? c.newValue : []).map(clean).filter(Boolean);
      if (JSON.stringify(next) === JSON.stringify(state.folders)) return;
      state.folders = next;
      if (isFolderId(state.active) && !state.folders[Number(state.active)]) state.active = "all";
      render();
      applyFilter(true);
    });
  } catch {
    /* storage events unavailable; each tab still works on its own */
  }

  // GitHub navigates with Turbo and can swap the list in place, so re-run on
  // soft navigation, when the panel disappears, or when the rows go stale.
  document.addEventListener("turbo:load", boot);
  window.addEventListener("popstate", boot);
  new MutationObserver(() => {
    if (!profileOwner()) return;
    const stale = state.repos.length && !state.repos[0].el.isConnected;
    if (!document.getElementById("shelf-side") || stale) boot();
  }).observe(document.body, { childList: true, subtree: true });

  boot();
})();
