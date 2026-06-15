export interface PushSubscriptionData {
  endpoint: string;
  keys: {
    p256dh: string;
    auth: string;
  };
  deviceId: string;
  createdAt?: number;
}

export interface PushPayload {
  title: string;
  body: string;
  tag?: string;
  url?: string;
}

interface RoomAliasStore {
  get<T = unknown>(key: string, type: "json"): Promise<T | null>;
  put(key: string, value: string): Promise<void>;
}

export interface Env {
  VAPID_PUBLIC_KEY: string;
  VAPID_PRIVATE_KEY: string;
  JAZZ_PEER: string;
  ROOM_ALIASES?: RoomAliasStore;
}
