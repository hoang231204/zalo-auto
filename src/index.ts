import "dotenv/config";
import { initSentry, Sentry } from "./sentry";
initSentry();

import express, { Request, Response, NextFunction } from "express";
import { WebhookClient } from "./webhookClient";
import { ZaloManager } from "./zaloManager";

const PORT = Number(process.env.PORT || 3001);
const DJANGO_WEBHOOK_URL =
  process.env.DJANGO_WEBHOOK_URL || "http://app:8000/api/v1/hrm/zalo/internal";
const ZALO_SYNC_SECRET = process.env.ZALO_SYNC_SECRET || "dev-zalo-sync-secret";
const SESSIONS_DIR = process.env.SESSIONS_DIR || "/data/sessions";
const USER_AGENT =
  process.env.USER_AGENT ||
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const webhookClient = new WebhookClient(DJANGO_WEBHOOK_URL, ZALO_SYNC_SECRET);
const zaloManager = new ZaloManager(SESSIONS_DIR, USER_AGENT, webhookClient);

const app = express();
app.use(express.json());

function verifyInternalSecret(req: Request, res: Response, next: NextFunction): void {
  const provided = req.header("X-Zalo-Sync-Secret");
  if (!provided || provided !== ZALO_SYNC_SECRET) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }
  next();
}

app.get("/health", (_req: Request, res: Response) => {
  res.json({
    ok: true,
    accounts: zaloManager.listAccounts().length,
  });
});

app.get("/accounts", verifyInternalSecret, (_req: Request, res: Response) => {
  res.json({ accounts: zaloManager.listAccounts() });
});

app.post("/qr", verifyInternalSecret, async (_req: Request, res: Response) => {
  try {
    const qrState = await zaloManager.startQrLogin();
    res.json(qrState);
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    res.status(500).json({ error: message });
  }
});

app.get("/qr/:id", verifyInternalSecret, (req: Request, res: Response) => {
  const qrId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
  const state = zaloManager.getQrState(qrId);
  if (!state) {
    res.status(404).json({ error: "QR session not found or expired" });
    return;
  }
  res.json(state);
});

app.post(
  "/accounts/:uid/disconnect",
  verifyInternalSecret,
  async (req: Request, res: Response) => {
    try {
      const uid = Array.isArray(req.params.uid) ? req.params.uid[0] : req.params.uid;
      await zaloManager.disconnectAccount(uid);
      res.json({ ok: true });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      res.status(500).json({ error: message });
    }
  }
);

app.post(
  "/accounts/:uid/sync",
  verifyInternalSecret,
  (req: Request, res: Response) => {
    try {
      const uid = Array.isArray(req.params.uid) ? req.params.uid[0] : req.params.uid;
      const days = Number(req.body?.days || 2);
      const job = zaloManager.startRecentSync(uid, days);
      res.json(job);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      res.status(400).json({ error: message });
    }
  }
);

app.get("/sync/:jobId", verifyInternalSecret, (req: Request, res: Response) => {
  const jobId = Array.isArray(req.params.jobId) ? req.params.jobId[0] : req.params.jobId;
  const job = zaloManager.getSyncJob(jobId);
  if (!job) {
    res.status(404).json({ error: "Sync job not found or expired" });
    return;
  }
  res.json(job);
});

Sentry.setupExpressErrorHandler(app);

async function bootstrap(): Promise<void> {
  app.listen(PORT, "0.0.0.0", () => {
    console.log(`[zalo-sync] Listening on port ${PORT}`);
    console.log(`[zalo-sync] Django webhook target: ${DJANGO_WEBHOOK_URL}`);
  });

  await zaloManager.restoreSavedSessions();
}

bootstrap().catch((err) => {
  console.error("[zalo-sync] Fatal startup error:", err);
  Sentry.captureException(err);
  process.exit(1);
});
