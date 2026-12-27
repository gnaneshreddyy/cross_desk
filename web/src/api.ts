// Thin REST client for the backend. Requests go to /api on the same origin: the Vite
// proxy in dev, and the /api/(.*) rewrite to the "api" service on Vercel.

export type User = { id: string; name: string; email: string };
export type Role = "owner" | "editor" | "viewer";

export type RoomSummary = {
  id: string;
  name: string;
  inviteCode: string;
  owner: User;
  _count: { members: number; documents: number };
};

export type RoomDetail = {
  id: string;
  name: string;
  inviteCode: string;
  owner: User;
  members: { userId: string; role: Role; user: User }[];
  documents: DocumentSummary[];
};

export type DocumentSummary = { id: string; title: string; language: string; updatedAt: string };
export type DocumentDetail = DocumentSummary & { roomId: string; content: string };

export type Version = {
  id: string;
  versionNumber: number;
  content: string;
  createdAt: string;
  creator: User;
};

// sessionStorage (not localStorage) so two tabs in the same browser can be
// signed in as two different users while cross-checking collaboration.
const TOKEN_KEY = "crossdesk.token";

export const auth = {
  get token() {
    return sessionStorage.getItem(TOKEN_KEY);
  },
  set token(value: string | null) {
    if (value) {
      sessionStorage.setItem(TOKEN_KEY, value);
    } else {
      sessionStorage.removeItem(TOKEN_KEY);
    }
  }
};

export class ApiError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  const headers: Record<string, string> = {};
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
  }
  if (auth.token) {
    headers.Authorization = `Bearer ${auth.token}`;
  }

  let response: Response;
  try {
    response = await fetch(`/api${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  } catch {
    throw new ApiError(0, "Cannot reach the backend. Is it running on port 4000?");
  }

  if (response.status === 204) {
    return undefined as T;
  }

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    if (response.status === 502 || response.status === 504) {
      throw new ApiError(response.status, "Cannot reach the backend. Is it running on port 4000?");
    }
    throw new ApiError(response.status, data.message ?? `Request failed (${response.status})`);
  }
  return data as T;
}

export const api = {
  login: (email: string, password: string) =>
    request<{ user: User; token: string }>("POST", "/auth/login", { email, password }),
  register: (name: string, email: string, password: string) =>
    request<{ user: User; token: string }>("POST", "/auth/register", { name, email, password }),
  me: () => request<{ user: User }>("GET", "/auth/me"),

  listRooms: () => request<{ rooms: RoomSummary[] }>("GET", "/rooms"),
  getRoom: (roomId: string) => request<{ room: RoomDetail }>("GET", `/rooms/${roomId}`),
  createRoom: (name: string) => request<{ room: RoomSummary }>("POST", "/rooms", { name }),
  joinRoom: (inviteCode: string) => request<{ room: RoomSummary }>("POST", "/rooms/join", { inviteCode }),

  createDocument: (roomId: string, title: string, language: string) =>
    request<{ document: DocumentDetail }>("POST", `/rooms/${roomId}/documents`, { title, language }),
  getDocument: (documentId: string) =>
    request<{ document: DocumentDetail; role: Role }>("GET", `/documents/${documentId}`),

  listVersions: (documentId: string) => request<{ versions: Version[] }>("GET", `/documents/${documentId}/versions`)
};
