export type DesiredState = "running" | "stopped";
export type RuntimeState = "stopped" | "starting" | "running" | "error";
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
  id: string;
  name: string;
  url: string;
  quality: string;
  pipeline: string;
  desired_state: DesiredState;
  runtime_state: RuntimeState;
  is_favorite: boolean;
  viewer_count: number;
  error_message: string | null;
  stream_url: string;
  player_mode: PlayerMode;
  last_metadata: StreamMetadata | null;
}

export interface CreateStreamRequest {
  name?: string | null;
  url: string;
  quality?: string;
  pipeline?: string;
  start?: boolean;
}

export interface UpdateStreamRequest {
  name?: string | null;
  url?: string | null;
  quality?: string | null;
  pipeline?: string | null;
  is_favorite?: boolean | null;
}

export interface StartStreamRequest {
  quality?: string | null;
}

export interface ProbeRequest {
  url: string;
}

export interface QuickPlayRequest {
  url: string;
  quality?: string | null;
}

export interface HealthResponse {
  status: "ok";
  lan_urls: string[];
}

export type WsEvent =
  | { type: "snapshot"; streams: StreamView[] }
  | { type: "stream_updated"; stream: StreamView }
  | { type: "stream_deleted"; stream_id: string };
