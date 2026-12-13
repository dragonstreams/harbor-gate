import { randomBytes } from "node:crypto";
import { validatePublicServerUrl } from "./instance-security";
import type { EmbyUser } from "./types";

const PLEX_TV = "https://plex.tv";
const CLIENT_ID = process.env.HARBORGATE_PLEX_CLIENT_ID?.trim() || "harborgate-control-panel";
const PRODUCT = "HarborGate";

type PendingPin = { state: string; expiresAt: number };
type PlexPin = { id: number; code: string; authToken?: string | null; expiresAt?: string };
type PlexAccount = {
  id?: number;
  username?: string;
  email?: string;
  subscription?: { active?: boolean; status?: string; plan?: string };
};
type PlexConnection = { uri?: string; protocol?: string; local?: boolean; relay?: boolean };
type PlexResource = { name?: string; provides?: string; owned?: boolean; clientIdentifier?: string; connections?: PlexConnection[] };
type AuthorizedPlexAccount = {
  state: string;
  token: string;
  adminName: string;
  servers: PlexResource[];
  expiresAt: number;
};

export type PlexServerOption = { machineIdentifier: string; name: string };

export type PlexShare = {
  id: string;
  invitedId: string;
  name: string;
  email: string;
  librarySectionIds: number[];
};

const pendingPins = new Map<number, PendingPin>();
const authorizedAccounts = new Map<number, AuthorizedPlexAccount>();

function headers(token?: string): Record<string, string> {
  return {
    Accept: "application/json",
    "X-Plex-Product": PRODUCT,
    "X-Plex-Version": "1.0.0",
    "X-Plex-Client-Identifier": CLIENT_ID,
    ...(token ? { "X-Plex-Token": token } : {}),
  };
}

async function plexResponse<T>(response: Response): Promise<T> {
  if (!response.ok) {
    const detail = (await response.text()).replace(/[\u0000-\u001f\u007f]+/g, " ").slice(0, 180);
    const message = detail.trim().toLowerCase() === "true" ? `Plex rejected the request (${response.status})` : detail;
    throw new Error(message || `Plex request failed (${response.status})`);
  }
  if (response.status === 204 || response.headers.get("content-length") === "0") return undefined as T;
  return response.json() as Promise<T>;
}

function authenticatedPlexTvUrl(path: string, token: string) {
  const url = new URL(path, PLEX_TV);
  url.searchParams.set("X-Plex-Token", token);
  return url.toString();
}

async function plexTextResponse(response: Response) {
  const text = await response.text();
  if (!response.ok || text.trim().toLowerCase() === "true") {
    throw new Error(`Plex sharing request failed (${response.status})`);
  }
  return text;
}

function xmlAttributes(source: string) {
  const attributes: Record<string, string> = {};
  for (const match of source.matchAll(/([\w:-]+)="([^"]*)"/g)) {
    attributes[match[1]] = match[2]
      .replace(/&quot;/g, "\"")
      .replace(/&apos;/g, "'")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&amp;/g, "&");
  }
  return attributes;
}

export async function createPlexPin() {
  const pin = await plexResponse<PlexPin>(await fetch(`${PLEX_TV}/api/v2/pins?strong=true`, {
    method: "POST",
    signal: AbortSignal.timeout(15_000),
    headers: headers(),
  }));
  const state = randomBytes(24).toString("base64url");
  pendingPins.set(pin.id, { state, expiresAt: Date.now() + 5 * 60_000 });
  return {
    pinId: pin.id,
    state,
    authUrl: `https://app.plex.tv/auth#?clientID=${encodeURIComponent(CLIENT_ID)}&code=${encodeURIComponent(pin.code)}&context%5Bdevice%5D%5Bproduct%5D=${encodeURIComponent(PRODUCT)}`,
  };
}

async function serverMachineIdentifier(serverUrl: string, signal: AbortSignal) {
  const response = await fetch(`${serverUrl}/identity`, {
    signal,
    redirect: "error",
    headers: headers(),
  });
  if (!response.ok) throw new Error(`Unable to verify the Plex server (${response.status})`);
  const text = await response.text();
  try {
    const data = JSON.parse(text) as { MediaContainer?: { machineIdentifier?: string }; machineIdentifier?: string };
    const identifier = data.MediaContainer?.machineIdentifier ?? data.machineIdentifier;
    if (identifier) return identifier;
  } catch {
    const identifier = text.match(/machineIdentifier=["']([^"']+)["']/i)?.[1];
    if (identifier) return identifier;
  }
  throw new Error("The selected resource did not return a valid Plex identity");
}

function serverOptions(account: AuthorizedPlexAccount): PlexServerOption[] {
  return account.servers.map((server) => ({
    machineIdentifier: server.clientIdentifier!,
    name: server.name || "Plex Media Server",
  }));
}

export async function completePlexPin(pinId: number, state: string) {
  const authorized = authorizedAccounts.get(pinId);
  if (authorized && authorized.state === state && authorized.expiresAt >= Date.now()) return serverOptions(authorized);

  const pending = pendingPins.get(pinId);
  if (!pending || pending.expiresAt < Date.now() || pending.state !== state) {
    if (pending?.expiresAt && pending.expiresAt < Date.now()) pendingPins.delete(pinId);
    throw new Error("Plex authorization expired. Please try again.");
  }
  const pin = await plexResponse<PlexPin>(await fetch(`${PLEX_TV}/api/v2/pins/${pinId}`, {
    signal: AbortSignal.timeout(15_000),
    headers: headers(),
  }));
  if (!pin.authToken) return null;
  pendingPins.delete(pinId);

  const account = await plexResponse<PlexAccount>(await fetch(`${PLEX_TV}/api/v2/user`, {
    signal: AbortSignal.timeout(15_000),
    headers: headers(pin.authToken),
  }));
  const subscription = account.subscription;
  const hasPlexPass = subscription?.active === true || subscription?.status?.toLowerCase() === "active" || subscription?.plan?.toLowerCase() === "lifetime";
  if (!hasPlexPass) throw new Error("An active Plex Pass owner account is required");

  const resources = await plexResponse<PlexResource[]>(await fetch(`${PLEX_TV}/api/v2/resources?includeHttps=1&includeRelay=1`, {
    signal: AbortSignal.timeout(15_000),
    headers: headers(pin.authToken),
  }));
  const servers = resources.filter((resource) => resource.clientIdentifier && resource.owned === true && resource.provides?.split(",").includes("server"));
  if (!servers.length) throw new Error("No owned Plex Media Servers were found on this account");

  const authorization: AuthorizedPlexAccount = {
    state,
    token: pin.authToken,
    adminName: account.username || account.email || "Plex owner",
    servers,
    expiresAt: Date.now() + 5 * 60_000,
  };
  authorizedAccounts.set(pinId, authorization);
  return serverOptions(authorization);
}

export async function selectPlexServer(pinId: number, state: string, machineIdentifier: string) {
  const authorization = authorizedAccounts.get(pinId);
  if (!authorization || authorization.state !== state || authorization.expiresAt < Date.now()) {
    authorizedAccounts.delete(pinId);
    throw new Error("Plex server selection expired. Please sign in again.");
  }
  const resource = authorization.servers.find((server) => server.clientIdentifier === machineIdentifier);
  if (!resource) throw new Error("Choose a Plex server owned by the authorized account");
  const connections = [...new Set((resource.connections ?? []).flatMap(({ uri }) => uri?.startsWith("https://") ? [uri] : []))];
  if (!connections.length) throw new Error("Plex did not advertise an HTTPS connection for this server. Check Plex Remote Access.");
  const signal = AbortSignal.timeout(6_000);
  const serverUrl = await Promise.race([
    Promise.any(connections.map(async (uri) => {
      const url = await validatePublicServerUrl(uri);
      if (await serverMachineIdentifier(url, signal) !== machineIdentifier) throw new Error("Plex server identity does not match");
      return url;
    })),
    new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true })),
  ]).catch(() => {
    throw new Error("Plex sign-in succeeded, but HarborGate could not verify the server over public HTTPS. Check Plex Remote Access.");
  });
  authorizedAccounts.delete(pinId);
  return { token: authorization.token, adminName: authorization.adminName, serverUrl, machineIdentifier };
}

export async function listPlexShares(token: string, machineIdentifier: string): Promise<PlexShare[]> {
  const response = await fetch(`${PLEX_TV}/api/users`, {
    signal: AbortSignal.timeout(10_000),
    redirect: "error",
    headers: { ...headers(token), Accept: "application/xml" },
  });
  const text = await plexTextResponse(response);
  if (!/<MediaContainer\b/i.test(text)) throw new Error("Plex did not return a shared-user list");
  const shares: PlexShare[] = [];
  for (const userMatch of text.matchAll(/<User\b([^>]*)>([\s\S]*?)<\/User>/gi)) {
    const user = xmlAttributes(userMatch[1]);
    const invitedId = user.id;
    if (!invitedId) continue;
    for (const serverMatch of userMatch[2].matchAll(/<Server\b([^>]*?)(?:\/>|>([\s\S]*?)<\/Server>)/gi)) {
      const server = xmlAttributes(serverMatch[1]);
      if (server.machineIdentifier !== machineIdentifier || !server.id) continue;
      const librarySectionIds = [...(serverMatch[2] ?? "").matchAll(/<Section\b([^>]*)\/?\s*>/gi)]
        .map((section) => xmlAttributes(section[1]))
        .filter((section) => section.shared !== "0")
        .map((section) => Number(section.id ?? section.key))
        .filter(Number.isFinite);
      shares.push({
        id: server.id,
        invitedId,
        name: user.username || user.title || user.email || "Plex user",
        email: user.email || "",
        librarySectionIds,
      });
    }
  }
  return shares;
}

export async function listPlexLastPlayback(serverUrl: string, token: string, invitedIds: string[]) {
  const lastPlayed = new Map<string, string | null>();
  const accounts = [...new Set(invitedIds)].filter((id) => /^\d+$/.test(id));
  const signal = AbortSignal.timeout(6_000);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(accounts.length, 8) }, async () => {
    while (!signal.aborted && next < accounts.length) {
      const id = accounts[next++];
      const query = new URLSearchParams({ accountID: id, sort: "viewedAt:desc", "X-Plex-Container-Start": "0", "X-Plex-Container-Size": "1" });
      try {
        const response = await fetch(`${serverUrl}/status/sessions/history/all?${query}`, {
          headers: headers(token), cache: "no-store", redirect: "error", signal,
        });
        if (!response.ok) continue;
        const { MediaContainer: history } = await response.json() as {
          MediaContainer?: { size?: number; Metadata?: { accountID?: number | string; viewedAt?: number | string }[] };
        };
        const entry = history?.Metadata?.[0];
        if (!entry && Number(history?.size) === 0) {
          lastPlayed.set(id, null);
        } else if (entry && String(entry.accountID) === id) {
          const seconds = Number(entry.viewedAt);
          if (Number.isFinite(seconds) && seconds > 0 && seconds <= Date.now() / 1000) {
            lastPlayed.set(id, new Date(seconds * 1000).toISOString());
          }
        }
      } catch {
        // Playback history should not block access management if Plex is unreachable.
      }
    }
  }));
  return lastPlayed;
}

export type PlexLibrary = { id: number; title: string; type: string };

export async function listPlexLibraries(token: string, machineIdentifier: string): Promise<PlexLibrary[]> {
  const response = await fetch(authenticatedPlexTvUrl(`/api/servers/${encodeURIComponent(machineIdentifier)}`, token), {
    signal: AbortSignal.timeout(15_000),
    headers: { ...headers(token), Accept: "application/xml" },
  });
  const text = await plexTextResponse(response);
  return [...text.matchAll(/<Section\b([^>]*)\/?\s*>/gi)].map((match) => {
    const section = xmlAttributes(match[1]);
    return {
      id: Number(section.id),
      title: section.title || "Untitled library",
      type: section.type || "library",
    };
  }).filter((section) => Number.isFinite(section.id));
}

export async function listPlexLibraryIds(token: string, machineIdentifier: string) {
  return (await listPlexLibraries(token, machineIdentifier)).map((section) => section.id);
}

export type PlexUserOption = { id: number; username: string; title: string };

function plexUserOptions(data: unknown, query: string): PlexUserOption[] {
  const queue: unknown[] = [data];
  const candidates: Record<string, unknown>[] = [];
  const visited = new Set<object>();
  while (queue.length) {
    const value = queue.shift();
    if (!value || typeof value !== "object" || visited.has(value)) continue;
    visited.add(value);
    if (Array.isArray(value)) {
      queue.push(...value);
      continue;
    }
    const account = value as Record<string, unknown>;
    const id = account.id ?? account.userId ?? account.userID ?? account.accountId;
    const username = account.username ?? account.userName ?? account.name;
    const title = account.title ?? account.friendlyName ?? account.email;
    if ((typeof id === "number" || typeof id === "string") && (typeof username === "string" || typeof title === "string")) {
      candidates.push(account);
    }
    for (const child of Object.values(account)) {
      if (child && typeof child === "object") queue.push(child);
    }
  }
  const normalizedQuery = query.toLowerCase();
  const seen = new Set<number>();
  return candidates.flatMap((account) => {
    const rawId = account.id ?? account.userId ?? account.userID ?? account.accountId;
    const username = [account.username, account.userName, account.name, account.title, account.email].find((value): value is string => typeof value === "string" && Boolean(value.trim())) ?? "";
    const title = [account.title, account.friendlyName, account.username, account.userName, account.email].find((value): value is string => typeof value === "string" && Boolean(value.trim())) ?? username;
    if (!username || ![username, title].some((value) => value.toLowerCase().includes(normalizedQuery))) return [];
    if ((typeof rawId !== "number" && typeof rawId !== "string") || !String(rawId).match(/^\d+$/)) return [];
    const id = Number(rawId);
    if (seen.has(id)) return [];
    seen.add(id);
    return [{ id, username, title }];
  }).slice(0, 8);
}

async function plexUserSearchRequest(token: string, path: string, query: string) {
  const url = new URL(path, PLEX_TV);
  url.searchParams.set("query", query);
  if (path === "/api/users") url.searchParams.set("username", query);
  url.searchParams.set("X-Plex-Token", token);
  url.searchParams.set("X-Plex-Client-Identifier", CLIENT_ID);
  const response = await fetch(url, {
    signal: AbortSignal.timeout(15_000),
    headers: headers(token),
  });
  const text = await response.text();
  if (!response.ok) return [];
  const jsonText = text.replace(/^\)\]\}',?\s*/, "").trim();
  if (jsonText && !/^[?]?true$/i.test(jsonText)) {
    try {
      return plexUserOptions(JSON.parse(jsonText) as unknown, query);
    } catch {
      const users = [...text.matchAll(/<User\b([^>]*)\/?\s*>/gi)].map((match) => xmlAttributes(match[1]));
      return plexUserOptions(users, query);
    }
  }
  return [];
}

export async function searchPlexUsers(token: string, query: string): Promise<PlexUserOption[]> {
  const encodedQuery = encodeURIComponent(query);
  const paths = [
    "/api/v2/users",
    `/api/v2/users/${encodedQuery}`,
    `/api/users/${encodedQuery}`,
    "/api/users",
    "/api/v2/home/users",
  ];
  for (const path of paths) {
    const results = await plexUserSearchRequest(token, path, query).catch(() => []);
    if (results.length) return results;
  }
  return [];
}

export async function invitePlexUser(token: string, machineIdentifier: string, invitedUser: PlexUserOption, librarySectionIds: number[]) {
  const response = await fetch(authenticatedPlexTvUrl("/api/v2/shared_servers", token), {
    method: "POST",
    signal: AbortSignal.timeout(15_000),
    headers: { ...headers(token), "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({
      machineIdentifier,
      librarySectionIds,
      settings: { allowTuners: 0, allowSync: 0 },
      invitedId: invitedUser.id,
    }),
  });
  const text = await response.text();
  if (!response.ok) {
    const detail = text.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, 180);
    throw new Error(detail || `Plex could not grant library access (${response.status})`);
  }
  if (!text || text.trim().toLowerCase() === "true") return null;
  try {
    const data = JSON.parse(text) as Record<string, unknown>;
    const share = data.sharedServer && typeof data.sharedServer === "object"
      ? data.sharedServer as Record<string, unknown>
      : data;
    const id = share.id ?? share.shareId;
    const invitedId = share.userID ?? share.userId ?? share.invitedId ?? invitedUser.id;
    if (id === undefined) return null;
    return {
      id: String(id),
      invitedId: String(invitedId),
      name: typeof share.username === "string" ? share.username : invitedUser.username,
      email: typeof share.email === "string" ? share.email : "",
      librarySectionIds,
    } satisfies PlexShare;
  } catch {
    return null;
  }
}

export async function revokePlexShare(token: string, machineIdentifier: string, shareId: string) {
  const path = `/api/servers/${encodeURIComponent(machineIdentifier)}/shared_servers/${encodeURIComponent(shareId)}`;
  const response = await fetch(authenticatedPlexTvUrl(path, token), {
    method: "DELETE",
    signal: AbortSignal.timeout(15_000),
    headers: headers(token),
  });
  if (!response.ok) throw new Error(`Plex could not revoke the share (${response.status})`);
}

export async function restorePlexShare(token: string, machineIdentifier: string, invitedId: string, librarySectionIds: number[]) {
  if (!librarySectionIds.length) throw new Error("The previous Plex library permissions could not be restored safely");
  const path = `/api/servers/${encodeURIComponent(machineIdentifier)}/shared_servers`;
  const response = await fetch(authenticatedPlexTvUrl(path, token), {
    method: "POST",
    signal: AbortSignal.timeout(15_000),
    headers: { ...headers(token), "Content-Type": "application/json" },
    body: JSON.stringify({
      server_id: machineIdentifier,
      shared_server: { invited_id: Number(invitedId), library_section_ids: librarySectionIds },
    }),
  });
  if (!response.ok) throw new Error(`Plex could not restore the share (${response.status})`);
}

export function plexShareUser(share: PlexShare, disabled = false): EmbyUser {
  return {
    Id: share.invitedId,
    Name: share.name,
    HasPassword: true,
    Policy: { IsAdministrator: false, IsDisabled: disabled },
  };
}
