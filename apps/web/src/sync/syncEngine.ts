import {
  getOutboxItems,
  removeOutboxItems,
  incrementOutboxAttempts,
  enqueueOutboxItem,
  getOutboxCount,
  saveNote,
  getNote,
  deleteNote,
} from "@notepad/core";

export type SyncStatus = "idle" | "saving" | "saved" | "offline" | "sync_failed";

export interface SyncEngineConfig {
  pushUrl?: string;
  pullUrl?: string;
  getAccessToken?: () => Promise<string | null> | string | null;
  refreshToken?: () => Promise<string | null>;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  autoPushDelayMs?: number; // 2000 ms (2 seconds after auto-save)
  fetchFn?: typeof fetch;
}

/**
 * Calculates exponential backoff with bounded random jitter (up to 30%).
 */
export function calculateBackoffWithJitter(
  attempt: number,
  baseMs = 1000,
  maxMs = 30000
): number {
  const exp = Math.min(maxMs, baseMs * Math.pow(2, Math.max(0, attempt)));
  const jitter = Math.random() * 0.3 * exp; // up to 30% jitter
  return Math.floor(exp + jitter);
}

export class SyncEngine {
  private status: SyncStatus = "idle";
  private statusListeners = new Set<(status: SyncStatus) => void>();
  private autoPushTimer: ReturnType<typeof setTimeout> | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private isPushing = false;
  private isOnline = typeof navigator !== "undefined" ? navigator.onLine : true;

  constructor(private config: SyncEngineConfig = {}) {
    this.setupNetworkListeners();
  }

  private setupNetworkListeners(): void {
    if (typeof window !== "undefined") {
      window.addEventListener("online", () => {
        this.isOnline = true;
        this.setStatus("idle");
        this.schedulePush(500); // Push quickly when connection restores
      });

      window.addEventListener("offline", () => {
        this.isOnline = false;
        this.setStatus("offline");
      });
    }
  }

  public getStatus(): SyncStatus {
    return this.status;
  }

  public subscribe(listener: (status: SyncStatus) => void): () => void {
    this.statusListeners.add(listener);
    listener(this.status);
    return () => {
      this.statusListeners.delete(listener);
    };
  }

  public setStatus(status: SyncStatus): void {
    if (this.status !== status) {
      this.status = status;
      for (const listener of this.statusListeners) {
        listener(status);
      }
    }
  }

  /**
   * Called when a local auto-save completes.
   * Enqueues the note mutation into the outbox and schedules push after 2 seconds.
   */
  public async onLocalNoteSaved(
    noteId: string,
    encryptedEnvelope: string,
    action: "upsert" | "delete" = "upsert"
  ): Promise<void> {
    await enqueueOutboxItem(noteId, action, encryptedEnvelope);
    this.schedulePush(this.config.autoPushDelayMs ?? 2000);
  }

  public async enqueueMutation(
    noteId: string,
    action: "upsert" | "delete" = "upsert",
    encryptedEnvelope: string = "",
    _version = 1
  ): Promise<void> {
    await this.onLocalNoteSaved(noteId, encryptedEnvelope, action);
  }

  /**
   * Pulls remote notes from Supabase sync API and persists them locally into IndexedDB.
   */
  public async pull(): Promise<boolean> {
    if (!this.isOnline || (typeof navigator !== "undefined" && !navigator.onLine)) {
      return false;
    }

    let token = this.config.getAccessToken ? await this.config.getAccessToken() : null;
    if (!token) {
      return false;
    }

    const basePullUrl = this.config.pullUrl || "/api/sync/pull";
    const fetchImpl = this.config.fetchFn || fetch;
    const isCustomFetch = Boolean(this.config.fetchFn);

    try {
      let cursor: string | undefined;
      let hasMore = true;
      let pageCount = 0;

      while (hasMore && pageCount < 20) {
        pageCount++;
        const separator = basePullUrl.includes("?") ? "&" : "?";
        const url = cursor
          ? `${basePullUrl}${separator}since=${encodeURIComponent(cursor)}&limit=200`
          : basePullUrl;

        let response = await fetchImpl(url, {
          method: "GET",
          credentials: isCustomFetch ? undefined : "include",
          headers: {
            Authorization: `Bearer ${token}`,
          },
        });

        if (response.status === 401 && this.config.refreshToken) {
          const fresh = await this.config.refreshToken();
          if (fresh) {
            token = fresh;
            response = await fetchImpl(url, {
              method: "GET",
              credentials: isCustomFetch ? undefined : "include",
              headers: {
                Authorization: `Bearer ${token}`,
              },
            });
          }
        }

        if (!response.ok) {
          return false;
        }

        const data = await response.json();
        if (!data || !Array.isArray(data.notes)) {
          return false;
        }

        for (const n of data.notes) {
          if (n.deleted) {
            await deleteNote(n.id, false);
          } else {
            await saveNote({
              id: n.id,
              encryptedEnvelope: n.encryptedEnvelope,
              version: n.version || 1,
              clientUpdatedAt: n.clientUpdatedAt || new Date().toISOString(),
              deleted: false,
              syncStatus: "synced",
            });
          }
        }

        hasMore = Boolean(data.hasMore && data.cursor && data.cursor !== cursor);
        cursor = data.cursor;
      }

      return true;
    } catch (err) {
      console.warn("Sync pull error:", err);
      return false;
    }
  }

  public schedulePush(delayMs: number = 2000): void {
    if (this.autoPushTimer !== null) {
      clearTimeout(this.autoPushTimer);
    }

    this.autoPushTimer = setTimeout(() => {
      this.autoPushTimer = null;
      this.push();
    }, delayMs);
  }

  /**
   * Executes the push operation to the backend sync API.
   */
  public async push(): Promise<boolean> {
    if (this.isPushing) return false;

    if (!this.isOnline || (typeof navigator !== "undefined" && !navigator.onLine)) {
      this.setStatus("offline");
      return false;
    }

    const allItems = await getOutboxItems(50);
    if (allItems.length === 0) {
      this.setStatus("saved");
      return true;
    }

    // Discard malformed empty-payload upsert poison pills if any exist
    const emptyUpsertIds = allItems
      .filter((i) => i.action === "upsert" && !i.payload)
      .map((i) => i.id);
    if (emptyUpsertIds.length > 0) {
      await removeOutboxItems(emptyUpsertIds);
    }

    const validItems = allItems.filter((i) => i.action === "delete" || Boolean(i.payload));
    if (validItems.length === 0) {
      this.setStatus("saved");
      return true;
    }

    // Chunk by byte budget (~1 MB) & item count (max 15) to stay well below serverless body limits
    const MAX_BATCH_BYTES = 1_000_000;
    const MAX_BATCH_COUNT = 15;
    const items: typeof validItems = [];
    let batchBytes = 0;
    for (const item of validItems) {
      const itemSize = (item.payload?.length || 0) + 256;
      if (items.length > 0 && (items.length >= MAX_BATCH_COUNT || batchBytes + itemSize > MAX_BATCH_BYTES)) {
        break;
      }
      items.push(item);
      batchBytes += itemSize;
    }

    let token = this.config.getAccessToken ? await this.config.getAccessToken() : null;
    if (!token) {
      this.setStatus("saved");
      return false;
    }

    this.isPushing = true;
    this.setStatus("saving");

    const pushUrl = this.config.pushUrl || "/api/sync/push";
    const fetchImpl = this.config.fetchFn || fetch;
    const isCustomFetch = Boolean(this.config.fetchFn);

    try {
      const payloadBody = JSON.stringify({
        mutations: items.map((item) => ({
          id: item.id,
          noteId: item.noteId,
          action: item.action,
          encryptedEnvelope: item.payload || "",
          version: 1,
          clientUpdatedAt: item.createdAt,
        })),
      });

      let response = await fetchImpl(pushUrl, {
        method: "POST",
        ...(isCustomFetch ? {} : { credentials: "include" as RequestCredentials }),
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: payloadBody,
      });

      if (response.status === 401 && this.config.refreshToken) {
        const fresh = await this.config.refreshToken();
        if (fresh) {
          token = fresh;
          response = await fetchImpl(pushUrl, {
            method: "POST",
            ...(isCustomFetch ? {} : { credentials: "include" as RequestCredentials }),
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${token}`,
            },
            body: payloadBody,
          });
        }
      }

      if (!response.ok) {
        throw new Error(`Sync push HTTP ${response.status}`);
      }

      const syncedIds = items.map((i) => i.id);
      await removeOutboxItems(syncedIds);

      // Mark pushed notes as synced in IndexedDB when available
      try {
        for (const item of items) {
          if (item.action === "upsert") {
            const localNote = await getNote(item.noteId);
            if (localNote && !localNote.deleted && localNote.syncStatus !== "synced") {
              await saveNote({ ...localNote, syncStatus: "synced" });
            }
          }
        }
      } catch {
        // Non-fatal in unit test mocks where IndexedDB isn't initialized
      }

      this.setStatus("saved");
      this.isPushing = false;

      // Check if more items arrived while pushing
      const remainingCount = await getOutboxCount();
      if (remainingCount > 0) {
        this.schedulePush(500);
      }

      return true;
    } catch {
      this.isPushing = false;
      this.setStatus("sync_failed");

      // Increment attempt count on all failed items
      let maxAttempts = 0;
      for (const item of items) {
        await incrementOutboxAttempts(item.id);
        maxAttempts = Math.max(maxAttempts, item.attempts + 1);
      }

      // Schedule retry with exponential backoff & jitter
      const retryDelay = calculateBackoffWithJitter(
        maxAttempts,
        this.config.baseBackoffMs,
        this.config.maxBackoffMs
      );

      if (this.retryTimer !== null) {
        clearTimeout(this.retryTimer);
      }
      this.retryTimer = setTimeout(() => {
        this.retryTimer = null;
        this.push();
      }, retryDelay);

      return false;
    }
  }

  public destroy(): void {
    if (this.autoPushTimer !== null) {
      clearTimeout(this.autoPushTimer);
      this.autoPushTimer = null;
    }
    if (this.retryTimer !== null) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    this.statusListeners.clear();
  }
}
