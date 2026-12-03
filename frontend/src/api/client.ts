import type {
  CreateStreamRequest,
  HealthResponse,
  ProbeRequest,
  QuickPlayRequest,
  StartStreamRequest,
  StreamMetadata,
  StreamView,
  UpdateStreamRequest,
} from "./types";

export class ApiError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
  }
}

function extractErrorMessage(payload: unknown, fallback: string): string {
  if (typeof payload === "object" && payload !== null && "detail" in payload) {
    const detail = (payload as { detail: unknown }).detail;
    if (typeof detail === "string" && detail.trim()) {
      return detail;
    }
    if (Array.isArray(detail)) {
      const messages = detail
        .map((item) => {
          if (typeof item === "object" && item !== null && "msg" in item) {
            const msg = (item as { msg: unknown }).msg;
            return typeof msg === "string" ? msg : null;
          }
          return typeof item === "string" ? item : null;
        })
        .filter((msg): msg is string => Boolean(msg));
      if (messages.length > 0) {
        return messages.join("; ");
      }
    }
  }
  return fallback;
}

async function apiFetch<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  if (init.body !== undefined && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }

  const response = await fetch(path, { ...init, headers });

  if (!response.ok) {
    const fallback = response.statusText || `Request failed with status ${response.status}`;
    let message = fallback;
    try {
      const body: unknown = await response.json();
      message = extractErrorMessage(body, fallback);
    } catch {
      // Ignore non-JSON error responses and keep HTTP fallback message.
    }
    throw new ApiError(response.status, message);
  }

  if (response.status === 204) {
    return null as T;
  }

  return (await response.json()) as T;
}

export function getHealth(): Promise<HealthResponse> {
  return apiFetch<HealthResponse>("/api/health");
}

export function listStreams(): Promise<StreamView[]> {
  return apiFetch<StreamView[]>("/api/streams");
}

export function createStream(payload: CreateStreamRequest): Promise<StreamView> {
  return apiFetch<StreamView>("/api/streams", {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

export function updateStream(id: string, payload: UpdateStreamRequest): Promise<StreamView> {
  return apiFetch<StreamView>(`/api/streams/${encodeURIComponent(id)}`, {
    method: "PATCH",
    body: JSON.stringify(payload),
  });
}

export async function deleteStream(id: string): Promise<void> {
  await apiFetch<null>(`/api/streams/${encodeURIComponent(id)}`, {
    method: "DELETE",
  });
}

export function startStream(id: string, payload?: StartStreamRequest): Promise<StreamView> {
  return apiFetch<StreamView>(`/api/streams/${encodeURIComponent(id)}/start`, {
    method: "POST",
    ...(payload !== undefined ? { body: JSON.stringify(payload) } : {}),
  });
}

export function stopStream(id: string): Promise<StreamView | null> {
  return apiFetch<StreamView | null>(`/api/streams/${encodeURIComponent(id)}/stop`, {
    method: "POST",
  });
}

export function probeStream(id: string): Promise<StreamView> {
  return apiFetch<StreamView>(`/api/streams/${encodeURIComponent(id)}/probe`, {
    method: "POST",
  });
}

export function probeUrl(payload: ProbeRequest): Promise<StreamMetadata> {
  return apiFetch<StreamMetadata>("/api/probe", {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

export function quickPlay(payload: QuickPlayRequest): Promise<StreamView> {
  return apiFetch<StreamView>("/api/quick-play", {
    method: "POST",
    body: JSON.stringify(payload),
  });
}
