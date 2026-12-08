import axios, { AxiosInstance } from "axios";
import { WebhookMessagePayload, WebhookStatusPayload } from "./types";
import { Sentry } from "./sentry";

const MAX_RETRIES = 3;
const RETRY_DELAY_MS = 1500;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class WebhookClient {
  private readonly http: AxiosInstance;

  constructor(baseUrl: string, secret: string) {
    this.http = axios.create({
      baseURL: baseUrl.replace(/\/+$/, ""),
      timeout: 15000,
      headers: {
        "Content-Type": "application/json",
        "X-Zalo-Sync-Secret": secret,
      },
    });
  }

  private async postWithRetry(path: string, payload: unknown): Promise<void> {
    let lastError: unknown;
    for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
      try {
        await this.http.post(path, payload);
        return;
      } catch (err: unknown) {
        lastError = err;
        const msg = err instanceof Error ? err.message : String(err);
        console.error(`[Webhook] POST ${path} failed (attempt ${attempt}/${MAX_RETRIES}): ${msg}`);
        if (attempt < MAX_RETRIES) {
          await sleep(RETRY_DELAY_MS * attempt);
        }
      }
    }
    console.error(`[Webhook] Exhausted retries for POST ${path}:`, lastError);
    Sentry.captureException(lastError, {
      tags: { component: "webhook", path },
    });
  }

  async sendMessage(payload: WebhookMessagePayload): Promise<void> {
    await this.postWithRetry("/webhook/message", payload);
  }

  async sendMessagesBatch(messages: WebhookMessagePayload[]): Promise<void> {
    if (messages.length === 0) return;
    const CHUNK_SIZE = 50;
    for (let i = 0; i < messages.length; i += CHUNK_SIZE) {
      const chunk = messages.slice(i, i + CHUNK_SIZE);
      await this.postWithRetry("/webhook/messages/batch", { messages: chunk });
    }
  }

  async sendStatus(payload: WebhookStatusPayload): Promise<void> {
    await this.postWithRetry("/webhook/status", payload);
  }
}
