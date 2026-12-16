import { webConfig } from "../config";

/**
 * Checks whether a JWT token is expired (or close to expiring within 30 seconds).
 */
export function isTokenExpired(token: string): boolean {
  if (!token) return true;
  try {
    const parts = token.split(".");
    if (parts.length !== 3) return true;
    const nodeBuffer = (globalThis as Record<string, any>).Buffer;
    const payloadJson = typeof atob === "function"
      ? atob(parts[1].replace(/-/g, "+").replace(/_/g, "/"))
      : nodeBuffer.from(parts[1], "base64").toString("utf-8");
    const payload = JSON.parse(payloadJson);
    if (!payload.exp) return false;
    // Buffer of 30 seconds before expiration
    return payload.exp * 1000 < Date.now() + 30_000;
  } catch {
    return true;
  }
}

const REFRESH_TOKEN_KEY = "notepad_refresh_token";
let inflightRefreshPromise: Promise<string | null> | null = null;

/**
 * Attempts to silently refresh the access token via the HTTP-only 15-day refresh cookie
 * or stored X-Refresh-Token header (needed when frontend & API are on separate .vercel.app origins).
 */
export async function refreshAccessToken(apiBaseUrl = webConfig.apiBaseUrl): Promise<string | null> {
  if (inflightRefreshPromise) {
    return inflightRefreshPromise;
  }

  inflightRefreshPromise = (async () => {
    try {
      const storedRefresh =
        typeof window !== "undefined" ? localStorage.getItem(REFRESH_TOKEN_KEY) : null;
      const headers: Record<string, string> = {};
      if (storedRefresh) {
        headers["X-Refresh-Token"] = storedRefresh;
      }

      const res = await fetch(`${apiBaseUrl}/auth/refresh`, {
        method: "POST",
        credentials: "include",
        headers,
      });
      if (!res.ok) return null;
      const data = await res.json();
      if (data?.accessToken && typeof window !== "undefined") {
        localStorage.setItem("notepad_token", data.accessToken);
        if (data.refreshToken) {
          localStorage.setItem(REFRESH_TOKEN_KEY, data.refreshToken);
        }
        return data.accessToken;
      }
    } catch {
      // Network errors or offline mode
    }
    return null;
  })();

  try {
    return await inflightRefreshPromise;
  } finally {
    inflightRefreshPromise = null;
  }
}

/**
 * Returns a valid, non-expired access token. Automatically rotates/refreshes if needed.
 */
export async function getValidAccessToken(apiBaseUrl = webConfig.apiBaseUrl): Promise<string | null> {
  if (typeof window === "undefined") return null;
  const current = localStorage.getItem("notepad_token");
  if (current && !isTokenExpired(current)) {
    return current;
  }
  return await refreshAccessToken(apiBaseUrl);
}

/**
 * Enhanced fetch wrapper with automatic JWT Authorization header and 401 retry on token refresh.
 */
export async function fetchWithAuth(
  input: RequestInfo | URL,
  init: RequestInit = {},
  apiBaseUrl = webConfig.apiBaseUrl
): Promise<Response> {
  let token = await getValidAccessToken(apiBaseUrl);
  const headers = new Headers(init.headers || {});
  if (token) {
    headers.set("Authorization", `Bearer ${token}`);
  }

  const response = await fetch(input, {
    ...init,
    headers,
    credentials: init.credentials || "include",
  });

  if (response.status === 401) {
    // Attempt silent refresh and retry once
    token = await refreshAccessToken(apiBaseUrl);
    if (token) {
      headers.set("Authorization", `Bearer ${token}`);
      return fetch(input, {
        ...init,
        headers,
        credentials: init.credentials || "include",
      });
    }
  }

  return response;
}
