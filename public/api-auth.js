const API_KEY_STORAGE_KEY = "remote-ai-access-api-key";
const API_KEY_HEADER_STORAGE_KEY = "remote-ai-access-api-key-header";
const ADMIN_TOKEN_STORAGE_KEY = "remote-ai-access-admin-token";
const THEME_STORAGE_KEY = "remote-ai-access-theme";

function applyStoredTheme() {
  const stored = localStorage.getItem(THEME_STORAGE_KEY);
  const theme = stored === "light" || stored === "dark"
    ? stored
    : (window.matchMedia?.("(prefers-color-scheme: dark)").matches ? "dark" : "light");
  document.documentElement.dataset.theme = theme === "light" ? "light" : "dark";
}

function installThemeToggle() {
  const actions = document.querySelector(".top-actions");
  if (!actions) return;
  const button = actions.querySelector(".page-theme-toggle") || (() => {
    if (document.getElementById("themeToggle")) return null;
    const created = document.createElement("button");
    created.id = "themeToggle";
    created.type = "button";
    created.className = "btn btn-soft page-theme-toggle";
    actions.append(created);
    return created;
  })();
  if (!button || button.dataset.themeBound === "true") return;
  button.dataset.themeBound = "true";
  button.textContent = document.documentElement.dataset.theme === "dark" ? "Light mode" : "Dark mode";
  button.addEventListener("click", () => {
    const next = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
    document.documentElement.dataset.theme = next;
    localStorage.setItem(THEME_STORAGE_KEY, next);
    button.textContent = next === "dark" ? "Light mode" : "Dark mode";
  });
}

applyStoredTheme();
if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", installThemeToggle, { once: true });
else installThemeToggle();

function normalizeHeaderName(name) {
  const value = String(name || "").trim().toLowerCase();
  return value || "x-api-key";
}

function getApiKey() {
  return String(localStorage.getItem(API_KEY_STORAGE_KEY) || "").trim();
}

function setApiKey(value) {
  const next = String(value || "").trim();
  if (!next) {
    localStorage.removeItem(API_KEY_STORAGE_KEY);
    return;
  }
  localStorage.setItem(API_KEY_STORAGE_KEY, next);
}

function getApiKeyHeaderName() {
  return normalizeHeaderName(localStorage.getItem(API_KEY_HEADER_STORAGE_KEY));
}

function setApiKeyHeaderName(value) {
  localStorage.setItem(API_KEY_HEADER_STORAGE_KEY, normalizeHeaderName(value));
}

function getAdminToken() {
  return String(localStorage.getItem(ADMIN_TOKEN_STORAGE_KEY) || "").trim();
}

function setAdminToken(value) {
  const next = String(value || "").trim();
  if (!next) {
    localStorage.removeItem(ADMIN_TOKEN_STORAGE_KEY);
    return;
  }
  localStorage.setItem(ADMIN_TOKEN_STORAGE_KEY, next);
}

function patchFetchForApiKey() {
  const originalFetch = window.fetch.bind(window);

  window.fetch = async function patchedFetch(input, init) {
    const nextInit = init ? { ...init } : {};
    let requestUrl = "";
    if (typeof input === "string") {
      requestUrl = input;
    } else if (input && typeof input.url === "string") {
      requestUrl = input.url;
    }

    let url;
    try {
      url = new URL(requestUrl || "/", window.location.origin);
    } catch {
      return originalFetch(input, nextInit);
    }

    if (url.origin !== window.location.origin || !url.pathname.startsWith("/api/")) {
      return originalFetch(input, nextInit);
    }

    const apiKey = getApiKey();
    if (!apiKey) {
      return originalFetch(input, nextInit);
    }

    const headerName = getApiKeyHeaderName();
    const headers = new Headers(nextInit.headers || (input instanceof Request ? input.headers : undefined));
    if (!headers.has(headerName)) {
      headers.set(headerName, apiKey);
    }
    nextInit.headers = headers;

    return originalFetch(input, nextInit);
  };
}

patchFetchForApiKey();

window.RemoteAiAuth = {
  getApiKey,
  setApiKey,
  getApiKeyHeaderName,
  setApiKeyHeaderName,
  getAdminToken,
  setAdminToken,
  keys: {
    apiKey: API_KEY_STORAGE_KEY,
    apiKeyHeader: API_KEY_HEADER_STORAGE_KEY,
    adminToken: ADMIN_TOKEN_STORAGE_KEY
  }
};
