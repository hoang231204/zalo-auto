export type AccountStatus = "CONNECTED" | "DISCONNECTED" | "EXPIRED";

export interface SavedSession {
  uid: string;
  display_name: string;
  phone_number: string;
  avatar_url: string;
  cookie: unknown;
  imei: string;
  userAgent: string;
  saved_at: string;
}

export interface WebhookStatusPayload {
  zalo_uid: string;
  display_name?: string;
  phone_number?: string;
  avatar_url?: string;
  status: AccountStatus;
  error?: string;
}

export interface WebhookAttachment {
  type: string;
  url?: string;
  title?: string;
  name?: string;
}

export interface WebhookMessagePayload {
  zalo_uid: string;
  thread_id: string;
  thread_type: "USER" | "GROUP";
  participant_uid: string;
  participant_name: string;
  participant_avatar: string;
  participant_phone: string;
  msg_id: string;
  sender_uid: string;
  sender_name: string;
  is_self: boolean;
  msg_type: "text" | "image" | "file" | "sticker" | "other";
  content: string;
  attachments: WebhookAttachment[];
  sent_at: string;
  raw_payload: Record<string, unknown>;
}

export interface QrLoginState {
  id: string;
  status: "GENERATING" | "READY" | "SCANNED" | "CONNECTED" | "EXPIRED" | "DECLINED" | "ERROR";
  qr_image?: string;
  zalo_uid?: string;
  display_name?: string;
  error?: string;
  created_at: number;
}

export interface SyncJobState {
  id: string;
  zalo_uid: string;
  days: number;
  status: "WAITING_CONFIRM" | "SYNCING" | "COMPLETED" | "FAILED";
  synced_conversations: number;
  total_conversations: number;
  synced_messages: number;
  error?: string;
  created_at: number;
}
