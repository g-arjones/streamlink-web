export type PlayerMode = "mpegts" | "native" | "hls";

export interface StreamMetadata {
  plugin: string;
  id: string | null;
  author: string | null;
  title: string | null;
  category: string | null;
  available_qualities: string[];
  probed_at: string;
}

export interface StreamView {
  channel_number: number | null;
  id: string;
  name: string;
  url: string;
  quality: string;
  pipeline: string;
  is_favorite: boolean;
  viewer_count: number;
  stream_url: string;
  hls_url: string;
  hls_live_sync_seconds?: number | null;
  player_mode: PlayerMode;
  is_offline: boolean;
  last_metadata: StreamMetadata | null;
}

export interface CreateStreamRequest {
  channel_number?: number;
  name?: string | null;
  url: string;
  quality?: string;
  pipeline?: string;
}

export interface UpdateStreamRequest {
  channel_number?: number;
  name?: string | null;
  url?: string | null;
  quality?: string | null;
  pipeline?: string | null;
  is_favorite?: boolean | null;
}

export interface ProbeRequest {
  url: string;
}

export interface QuickPlayRequest {
  url: string;
  quality?: string | null;
  name?: string | null;
}

export interface HealthResponse {
  status: "ok";
  lan_urls: string[];
}

export type WsEvent =
  | { type: "snapshot"; streams: StreamView[] }
  | { type: "stream_updated"; stream: StreamView }
  | { type: "stream_deleted"; stream_id: string };
