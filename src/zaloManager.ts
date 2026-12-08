import fs from "fs";
import path from "path";
import crypto from "crypto";
import { Zalo, ThreadType, LoginQRCallbackEventType } from "zca-js";
import {
  AccountStatus,
  QrLoginState,
  SavedSession,
  SyncJobState,
  WebhookAttachment,
  WebhookMessagePayload,
} from "./types";
import { WebhookClient } from "./webhookClient";
import { Sentry } from "./sentry";

interface CachedProfile {
  name: string;
  avatar: string;
  phone: string;
  fetchedAt: number;
}

interface ActiveAccount {
  uid: string;
  displayName: string;
  phoneNumber: string;
  avatarUrl: string;
  status: AccountStatus;
  api: any;
  lastMsgId?: string;
  reconnectTimer?: NodeJS.Timeout;
}

const PROFILE_CACHE_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours
const QR_TTL_MS = 5 * 60 * 1000; // 5 minutes
const SYNC_JOB_TTL_MS = 30 * 60 * 1000; // 30 minutes
const DEFAULT_CATCHUP_DAYS = 2;

export class ZaloManager {
  private readonly sessionsDir: string;
  private readonly userAgent: string;
  private readonly webhook: WebhookClient;
  private readonly accounts = new Map<string, ActiveAccount>();
  private readonly profileCache = new Map<string, CachedProfile>();
  private readonly qrStates = new Map<string, QrLoginState>();
  private readonly syncJobs = new Map<string, SyncJobState>();

  constructor(sessionsDir: string, userAgent: string, webhook: WebhookClient) {
    this.sessionsDir = sessionsDir;
    this.userAgent = userAgent;
    this.webhook = webhook;

    if (!fs.existsSync(this.sessionsDir)) {
      fs.mkdirSync(this.sessionsDir, { recursive: true });
    }
  }

  async restoreSavedSessions(): Promise<void> {
    const files = fs
      .readdirSync(this.sessionsDir)
      .filter((f) => f.endsWith(".json"));

    console.log(`[ZaloManager] Found ${files.length} saved session(s) in ${this.sessionsDir}`);

    for (const file of files) {
      const fullPath = path.join(this.sessionsDir, file);
      try {
        const raw = fs.readFileSync(fullPath, "utf-8");
        const session = JSON.parse(raw) as SavedSession;
        await this.loginWithSavedSession(session);
      } catch (err) {
        console.error(`[ZaloManager] Failed to restore session ${file}:`, err);
      }
    }
  }

  private sessionFilePath(uid: string): string {
    const safeUid = uid.replace(/[^a-zA-Z0-9_-]/g, "");
    return path.join(this.sessionsDir, `${safeUid}.json`);
  }

  private saveSession(session: SavedSession): void {
    fs.writeFileSync(
      this.sessionFilePath(session.uid),
      JSON.stringify(session, null, 2),
      { mode: 0o600 }
    );
  }

  private removeSessionFile(uid: string): void {
    const filePath = this.sessionFilePath(uid);
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
    }
  }

  private async loginWithSavedSession(session: SavedSession): Promise<void> {
    const zalo = new Zalo({ selfListen: true, logging: false });
    try {
      const api = await zalo.login({
        cookie: session.cookie as any,
        imei: session.imei,
        userAgent: session.userAgent || this.userAgent,
      });

      const uid = String(api.getOwnId() || session.uid);
      await this.attachAccount(uid, api, {
        displayName: session.display_name,
        phoneNumber: session.phone_number,
        avatarUrl: session.avatar_url,
      });
    } catch (err: unknown) {
      const errorMsg = err instanceof Error ? err.message : String(err);
      console.error(`[ZaloManager] Session expired for UID ${session.uid}: ${errorMsg}`);
      await this.webhook.sendStatus({
        zalo_uid: session.uid,
        display_name: session.display_name,
        phone_number: session.phone_number,
        avatar_url: session.avatar_url,
        status: "EXPIRED",
        error: errorMsg,
      });
    }
  }

  async startQrLogin(): Promise<QrLoginState> {
    this.cleanupOldQrStates();

    const qrId = crypto.randomUUID();
    const state: QrLoginState = {
      id: qrId,
      status: "GENERATING",
      created_at: Date.now(),
    };
    this.qrStates.set(qrId, state);

    const zalo = new Zalo({ selfListen: true, logging: false });
    let capturedLoginInfo: { cookie?: unknown; imei?: string; userAgent?: string } = {};

    let resolveQrReady!: () => void;
    const qrReadyPromise = new Promise<void>((resolve) => {
      resolveQrReady = resolve;
    });

    const timeoutHandle = setTimeout(() => {
      resolveQrReady();
    }, 15000);

    zalo
      .loginQR(
        {
          userAgent: this.userAgent,
        },
        (event: any) => {
          switch (event?.type) {
            case LoginQRCallbackEventType.QRCodeGenerated: {
              const image = event?.data?.image as string | undefined;
              state.status = "READY";
              state.qr_image = image
                ? image.startsWith("data:image")
                  ? image
                  : `data:image/png;base64,${image}`
                : undefined;
              clearTimeout(timeoutHandle);
              resolveQrReady();
              break;
            }
            case LoginQRCallbackEventType.QRCodeScanned: {
              state.status = "SCANNED";
              break;
            }
            case LoginQRCallbackEventType.QRCodeExpired: {
              state.status = "EXPIRED";
              state.error = "QR code expired. Please generate a new QR code.";
              clearTimeout(timeoutHandle);
              resolveQrReady();
              break;
            }
            case LoginQRCallbackEventType.QRCodeDeclined: {
              state.status = "DECLINED";
              state.error = "Login declined on Zalo mobile app.";
              clearTimeout(timeoutHandle);
              resolveQrReady();
              break;
            }
            case LoginQRCallbackEventType.GotLoginInfo: {
              if (event?.data) {
                capturedLoginInfo = {
                  cookie: event.data.cookie,
                  imei: event.data.imei,
                  userAgent: event.data.userAgent || this.userAgent,
                };
              }
              break;
            }
            default:
              break;
          }
        }
      )
      .then(async (api: any) => {
        const uid = String(api.getOwnId());
        const profile = await this.fetchOwnProfile(api, uid);

        const ctx = typeof api.getContext === "function" ? api.getContext() : {};
        const rawCookie =
          capturedLoginInfo.cookie ||
          (typeof api.getCookie === "function" ? api.getCookie() : undefined);
        const serializedCookie =
          rawCookie && typeof (rawCookie as any).toJSON === "function"
            ? (rawCookie as any).toJSON()
            : rawCookie;

        const session: SavedSession = {
          uid,
          display_name: profile.name || `Zalo ${uid}`,
          phone_number: profile.phone || "",
          avatar_url: profile.avatar || "",
          cookie: serializedCookie,
          imei: capturedLoginInfo.imei || ctx?.imei || "",
          userAgent: capturedLoginInfo.userAgent || ctx?.userAgent || this.userAgent,
          saved_at: new Date().toISOString(),
        };

        this.saveSession(session);
        await this.attachAccount(uid, api, {
          displayName: session.display_name,
          phoneNumber: session.phone_number,
          avatarUrl: session.avatar_url,
        });

        state.status = "CONNECTED";
        state.zalo_uid = uid;
        state.display_name = session.display_name;
      })
      .catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        console.error(`[ZaloManager] QR login failed (${qrId}): ${msg}`);
        Sentry.captureException(err, { tags: { component: "qr_login", qrId } });
        if (state.status !== "EXPIRED" && state.status !== "DECLINED") {
          state.status = "ERROR";
          state.error = msg;
        }
        clearTimeout(timeoutHandle);
        resolveQrReady();
      });

    await qrReadyPromise;
    return { ...state };
  }

  getQrState(qrId: string): QrLoginState | undefined {
    this.cleanupOldQrStates();
    const state = this.qrStates.get(qrId);
    return state ? { ...state } : undefined;
  }

  private cleanupOldQrStates(): void {
    const now = Date.now();
    for (const [id, st] of this.qrStates.entries()) {
      if (now - st.created_at > QR_TTL_MS) {
        this.qrStates.delete(id);
      }
    }
  }

  private async fetchOwnProfile(
    api: any,
    uid: string
  ): Promise<{ name: string; phone: string; avatar: string }> {
    try {
      if (typeof api.fetchAccountInfo === "function") {
        const info = await api.fetchAccountInfo();
        const profile = info?.profile || info;
        if (profile) {
          return {
            name: profile.displayName || profile.zaloName || profile.username || "",
            phone: profile.phoneNumber || "",
            avatar: profile.avatar || "",
          };
        }
      }
    } catch {
      // Fallback to getUserInfo below
    }

    const fallback = await this.getCachedProfile(api, uid);
    return {
      name: fallback.name,
      phone: fallback.phone,
      avatar: fallback.avatar,
    };
  }

  private async getCachedProfile(api: any, uid: string): Promise<CachedProfile> {
    const existing = this.profileCache.get(uid);
    if (existing && Date.now() - existing.fetchedAt < PROFILE_CACHE_TTL_MS) {
      return existing;
    }

    const fallback: CachedProfile = {
      name: "",
      avatar: "",
      phone: "",
      fetchedAt: Date.now(),
    };

    try {
      if (typeof api.getUserInfo === "function") {
        const res = await api.getUserInfo(uid);
        const profile =
          res?.changed_profiles?.[uid] ||
          res?.unchanged_profiles?.[uid] ||
          res?.[uid];
        if (profile) {
          const cached: CachedProfile = {
            name: profile.displayName || profile.zaloName || profile.dName || "",
            avatar: profile.avatar || "",
            phone: profile.phoneNumber || "",
            fetchedAt: Date.now(),
          };
          this.profileCache.set(uid, cached);
          return cached;
        }
      }
    } catch (err) {
      console.warn(`[ZaloManager] getUserInfo(${uid}) failed:`, err);
    }

    this.profileCache.set(uid, fallback);
    return fallback;
  }

  private async attachAccount(
    uid: string,
    api: any,
    meta: { displayName: string; phoneNumber: string; avatarUrl: string }
  ): Promise<void> {
    const existing = this.accounts.get(uid);
    if (existing) {
      this.stopAccountListener(existing);
    }

    const account: ActiveAccount = {
      uid,
      displayName: meta.displayName || `Zalo ${uid}`,
      phoneNumber: meta.phoneNumber || "",
      avatarUrl: meta.avatarUrl || "",
      status: "CONNECTED",
      api,
    };

    this.accounts.set(uid, account);

    api.listener.on("connected", () => {
      console.log(`[ZaloManager] Listener connected for ${account.displayName} (${uid})`);
      account.status = "CONNECTED";
      void this.webhook.sendStatus({
        zalo_uid: uid,
        display_name: account.displayName,
        phone_number: account.phoneNumber,
        avatar_url: account.avatarUrl,
        status: "CONNECTED",
      });

      // Mechanism 1: Auto-request recent offline messages from Zalo Web buffer on connect
      try {
        if (typeof api.listener.requestOldMessages === "function") {
          api.listener.requestOldMessages(ThreadType.User, account.lastMsgId || null);
        }
      } catch (err) {
        console.warn(`[ZaloManager] requestOldMessages failed for UID ${uid}:`, err);
      }
    });

    api.listener.on("message", (message: any) => {
      void this.handleIncomingMessage(account, message);
    });

    api.listener.on("old_messages", (messages: any[], type: ThreadType) => {
      void this.handleOldMessages(account, messages, type);
    });

    api.listener.on("closed", () => {
      console.warn(`[ZaloManager] Listener closed for UID ${uid}`);
      if (this.accounts.get(uid) !== account) return;
      account.status = "EXPIRED";
      void this.webhook.sendStatus({
        zalo_uid: uid,
        display_name: account.displayName,
        phone_number: account.phoneNumber,
        avatar_url: account.avatarUrl,
        status: "EXPIRED",
        error: "Zalo WebSocket connection closed. Please re-scan QR if it does not recover.",
      });
    });

    api.listener.on("error", (err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[ZaloManager] Listener error for UID ${uid}: ${msg}`);
      Sentry.captureException(err, { tags: { component: "zalo_listener", uid } });
    });

    api.listener.start();

    await this.webhook.sendStatus({
      zalo_uid: uid,
      display_name: account.displayName,
      phone_number: account.phoneNumber,
      avatar_url: account.avatarUrl,
      status: "CONNECTED",
    });
  }

  private stopAccountListener(account: ActiveAccount): void {
    if (account.reconnectTimer) {
      clearTimeout(account.reconnectTimer);
    }
    try {
      if (account.api?.listener && typeof account.api.listener.stop === "function") {
        account.api.listener.stop();
      }
    } catch {
      // ignore stop errors
    }
  }

  async disconnectAccount(uid: string): Promise<boolean> {
    const account = this.accounts.get(uid);
    if (account) {
      this.stopAccountListener(account);
      this.accounts.delete(uid);
    }
    this.removeSessionFile(uid);
    await this.webhook.sendStatus({
      zalo_uid: uid,
      status: "DISCONNECTED",
    });
    return true;
  }

  listAccounts(): Array<{
    zalo_uid: string;
    display_name: string;
    phone_number: string;
    avatar_url: string;
    status: AccountStatus;
  }> {
    return Array.from(this.accounts.values()).map((acc) => ({
      zalo_uid: acc.uid,
      display_name: acc.displayName,
      phone_number: acc.phoneNumber,
      avatar_url: acc.avatarUrl,
      status: acc.status,
    }));
  }

  private async buildWebhookPayloadFromMessage(
    account: ActiveAccount,
    message: any
  ): Promise<WebhookMessagePayload | null> {
    const data = message?.data || {};
    const threadId = String(message?.threadId || data?.idTo || data?.uidFrom || "");
    if (!threadId) return null;

    const isGroup = message?.type === ThreadType.Group;
    const isSelf = Boolean(message?.isSelf || String(data?.uidFrom) === account.uid);
    const senderUid = String(data?.uidFrom || (isSelf ? account.uid : threadId));
    const participantUid = isGroup ? threadId : isSelf ? String(data?.idTo || threadId) : senderUid;

    let participantName = data?.dName || "";
    let participantAvatar = "";
    let participantPhone = "";

    if (!isGroup && participantUid) {
      const profile = await this.getCachedProfile(account.api, participantUid);
      if (profile.name) participantName = profile.name;
      participantAvatar = profile.avatar;
      participantPhone = profile.phone;
    }

    const { msgType, content, attachments } = this.extractMessageContent(data);
    const msgId = String(data?.msgId || data?.cliMsgId || `${threadId}-${data?.ts || Date.now()}`);
    const tsNum = Number(data?.ts);
    const sentAt =
      Number.isFinite(tsNum) && tsNum > 0
        ? new Date(tsNum).toISOString()
        : new Date().toISOString();

    if (data?.msgId && String(data.msgId) !== "0") {
      account.lastMsgId = String(data.msgId);
    }

    return {
      zalo_uid: account.uid,
      thread_id: threadId,
      thread_type: isGroup ? "GROUP" : "USER",
      participant_uid: participantUid,
      participant_name: participantName || participantUid,
      participant_avatar: participantAvatar,
      participant_phone: participantPhone,
      msg_id: msgId,
      sender_uid: senderUid,
      sender_name: isSelf ? account.displayName : data?.dName || participantName || senderUid,
      is_self: isSelf,
      msg_type: msgType,
      content,
      attachments,
      sent_at: sentAt,
      raw_payload: data,
    };
  }

  private async handleIncomingMessage(account: ActiveAccount, message: any): Promise<void> {
    try {
      const payload = await this.buildWebhookPayloadFromMessage(account, message);
      if (!payload) return;
      await this.webhook.sendMessage(payload);
    } catch (err) {
      console.error("[ZaloManager] Failed to handle incoming message:", err);
      Sentry.captureException(err, {
        tags: { component: "handle_message", uid: account.uid },
      });
    }
  }

  private async handleOldMessages(
    account: ActiveAccount,
    messages: any[],
    type: ThreadType
  ): Promise<void> {
    if (!Array.isArray(messages) || messages.length === 0) return;
    if (type !== ThreadType.User) return;

    try {
      const cutoffTs = Date.now() - DEFAULT_CATCHUP_DAYS * 24 * 60 * 60 * 1000;
      const filtered = messages
        .filter((m) => {
          const ts = Number(m?.data?.ts || 0);
          return !ts || ts >= cutoffTs;
        })
        .sort((a, b) => Number(a?.data?.ts || 0) - Number(b?.data?.ts || 0));

      const payloads: WebhookMessagePayload[] = [];
      for (const msg of filtered) {
        const p = await this.buildWebhookPayloadFromMessage(account, msg);
        if (p) payloads.push(p);
      }

      if (payloads.length > 0) {
        console.log(
          `[ZaloManager] Catching up ${payloads.length} old message(s) for UID ${account.uid}`
        );
        await this.webhook.sendMessagesBatch(payloads);
      }
    } catch (err) {
      console.error("[ZaloManager] Failed to handle old_messages:", err);
      Sentry.captureException(err, {
        tags: { component: "old_messages", uid: account.uid },
      });
    }
  }

  private cleanupOldSyncJobs(): void {
    const now = Date.now();
    for (const [id, job] of this.syncJobs.entries()) {
      if (now - job.created_at > SYNC_JOB_TTL_MS) {
        this.syncJobs.delete(id);
      }
    }
  }

  getSyncJob(jobId: string): SyncJobState | undefined {
    this.cleanupOldSyncJobs();
    const job = this.syncJobs.get(jobId);
    return job ? { ...job } : undefined;
  }

  startRecentSync(uid: string, days = DEFAULT_CATCHUP_DAYS): SyncJobState {
    this.cleanupOldSyncJobs();
    const account = this.accounts.get(uid);
    if (!account || account.status !== "CONNECTED") {
      throw new Error(`Zalo account ${uid} is not connected`);
    }

    const safeDays = Math.min(14, Math.max(1, Math.floor(days) || DEFAULT_CATCHUP_DAYS));
    const jobId = crypto.randomUUID();
    const job: SyncJobState = {
      id: jobId,
      zalo_uid: uid,
      days: safeDays,
      status: "WAITING_CONFIRM",
      synced_conversations: 0,
      total_conversations: 0,
      synced_messages: 0,
      created_at: Date.now(),
    };
    this.syncJobs.set(jobId, job);

    void this.runPhoneSyncJob(account, job);
    return { ...job };
  }

  private async runPhoneSyncJob(account: ActiveAccount, job: SyncJobState): Promise<void> {
    try {
      const fromTs = Date.now() - job.days * 24 * 60 * 60 * 1000;
      const result = await account.api.syncMessages({
        from: fromTs,
        deviceName: "AVT HR ZaloSync",
        messages: true,
        confirmTimeout: 120000,
        batchTimeout: 30000,
        onProgress: (progress: any) => {
          if (progress?.type === "conversations") {
            job.status = "SYNCING";
            job.total_conversations = Number(progress.total || 0);
          } else if (progress?.type === "messages") {
            job.status = "SYNCING";
            job.synced_conversations = Number(progress.conversations || 0);
            job.total_conversations = Number(progress.totalConversations || job.total_conversations);
            job.synced_messages = Number(progress.messages || 0);
          }
        },
      });

      job.status = "SYNCING";
      const payloads: WebhookMessagePayload[] = [];
      const conversations = Array.isArray(result?.conversations) ? result.conversations : [];

      for (const conv of conversations) {
        if (conv.type !== ThreadType.User || !conv.threadId) continue;
        const threadId = String(conv.threadId);
        const profile = await this.getCachedProfile(account.api, threadId);

        const sortedMsgs = [...(conv.messages || [])]
          .filter((m: any) => Number(m.ts || 0) >= fromTs)
          .sort((a: any, b: any) => Number(a.ts || 0) - Number(b.ts || 0));

        for (const m of sortedMsgs) {
          const rawMsgId = m.msgId && m.msgId !== "0" ? String(m.msgId) : String(m.cliMsgId || "");
          if (!rawMsgId) continue;

          const isSelf = Boolean(m.uidFrom && String(m.uidFrom) === account.uid);
          const senderUid = String(m.uidFrom || (isSelf ? account.uid : threadId));
          const { msgType, content, attachments } = this.parseSyncedMessageContent(m);
          const tsNum = Number(m.ts);
          const sentAt =
            Number.isFinite(tsNum) && tsNum > 0
              ? new Date(tsNum).toISOString()
              : new Date().toISOString();

          payloads.push({
            zalo_uid: account.uid,
            thread_id: threadId,
            thread_type: "USER",
            participant_uid: threadId,
            participant_name: profile.name || threadId,
            participant_avatar: profile.avatar || "",
            participant_phone: profile.phone || "",
            msg_id: rawMsgId,
            sender_uid: senderUid,
            sender_name: isSelf ? account.displayName : profile.name || senderUid,
            is_self: isSelf,
            msg_type: msgType,
            content,
            attachments,
            sent_at: sentAt,
            raw_payload: m,
          });
        }
      }

      if (payloads.length > 0) {
        await this.webhook.sendMessagesBatch(payloads);
      }

      job.synced_messages = payloads.length;
      job.synced_conversations = conversations.filter(
        (c: any) => c.type === ThreadType.User && c.threadId
      ).length;
      job.status = "COMPLETED";
      console.log(
        `[ZaloManager] Phone sync completed for UID ${account.uid}: ${job.synced_messages} messages`
      );
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[ZaloManager] Phone sync failed for UID ${account.uid}: ${msg}`);
      Sentry.captureException(err, {
        tags: { component: "phone_sync", uid: account.uid },
      });
      job.status = "FAILED";
      job.error = msg;
    }
  }

  private parseSyncedMessageContent(msg: any): {
    msgType: "text" | "image" | "file" | "sticker" | "other";
    content: string;
    attachments: WebhookAttachment[];
  } {
    const rawText = typeof msg?.content === "string" ? msg.content : "";
    const attachments: WebhookAttachment[] = [];

    if (rawText.startsWith("{") && rawText.endsWith("}")) {
      try {
        const parsed = JSON.parse(rawText);
        return this.extractMessageContent({
          content: parsed,
          msgType: String(msg?.msgType || ""),
        });
      } catch {
        // Treat as plain text if not valid JSON
      }
    }

    if (rawText) {
      return { msgType: "text", content: rawText, attachments };
    }

    return {
      msgType: "other",
      content: "[Tin nhắn đa phương tiện]",
      attachments,
    };
  }

  private extractMessageContent(data: any): {
    msgType: "text" | "image" | "file" | "sticker" | "other";
    content: string;
    attachments: WebhookAttachment[];
  } {
    const rawContent = data?.content;
    const attachments: WebhookAttachment[] = [];

    if (typeof rawContent === "string") {
      return {
        msgType: "text",
        content: rawContent,
        attachments,
      };
    }

    if (rawContent && typeof rawContent === "object") {
      const href = rawContent.href || rawContent.thumb || rawContent.hdUrl || "";
      const title = rawContent.title || rawContent.description || "";
      const msgTypeRaw = String(data?.msgType || "").toLowerCase();

      if (msgTypeRaw.includes("photo") || msgTypeRaw.includes("image")) {
        if (href) {
          attachments.push({ type: "image", url: href, title });
        }
        return {
          msgType: "image",
          content: title || "[Hình ảnh]",
          attachments,
        };
      }

      if (msgTypeRaw.includes("sticker")) {
        return {
          msgType: "sticker",
          content: "[Sticker]",
          attachments,
        };
      }

      if (msgTypeRaw.includes("share.file") || msgTypeRaw.includes("file")) {
        attachments.push({
          type: "file",
          url: href,
          name: title || "file",
        });
        return {
          msgType: "file",
          content: title ? `[Tệp đính kèm: ${title}]` : "[Tệp đính kèm]",
          attachments,
        };
      }

      if (href) {
        attachments.push({ type: "other", url: href, title });
      }
      return {
        msgType: "other",
        content: title || `[${data?.msgType || "Tin nhắn đa phương tiện"}]`,
        attachments,
      };
    }

    return {
      msgType: "other",
      content: "[Tin nhắn không hỗ trợ hiển thị]",
      attachments,
    };
  }
}
