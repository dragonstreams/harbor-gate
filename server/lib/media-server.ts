import type { EmbyPolicy, EmbyUser, ServerId } from "./types";

export function normalizeMediaServerUrl(serverId: ServerId, value: string) {
  const trimmed = value.trim().replace(/\/+$/, "");
  if (serverId !== "emby") return trimmed;
  const url = new URL(trimmed);
  if (!url.pathname.toLowerCase().endsWith("/emby")) {
    url.pathname = `${url.pathname.replace(/\/+$/, "")}/emby`;
  }
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}

const childServerType = process.env.HARBORGATE_MODE === "child" ? process.env.HARBORGATE_SERVER_TYPE as ServerId | undefined : undefined;
const configuredChildServerUrl = process.env.HARBORGATE_SERVER_URL?.trim();
const childServerUrl = childServerType && configuredChildServerUrl ? normalizeMediaServerUrl(childServerType, configuredChildServerUrl) : undefined;

export const MEDIA_SERVERS: Record<ServerId, { label: string; url: string; hostname: string }> = {
  emby: { label: "Emby", url: normalizeMediaServerUrl("emby", "https://33923.brr.savethecdn.com"), hostname: "33923.brr.savethecdn.com" },
  jellyfin: { label: "Jellyfin", url: "https://36213.brr.savethecdn.com", hostname: "36213.brr.savethecdn.com" },
  plex: { label: "Plex", url: childServerUrl || "https://app.plex.tv", hostname: childServerUrl ? new URL(childServerUrl).host : "app.plex.tv" },
};

if (childServerType && childServerUrl && ["emby", "jellyfin", "plex"].includes(childServerType)) {
  MEDIA_SERVERS[childServerType] = {
    ...MEDIA_SERVERS[childServerType],
    url: childServerUrl,
    hostname: new URL(childServerUrl).host,
  };
}

export const CONFIGURED_CHILD_SERVER = childServerType && ["emby", "jellyfin", "plex"].includes(childServerType) ? childServerType : null;

function clientHeader(serverId: ServerId) {
  return `MediaBrowser Client="HarborGate", Device="Secure Control Panel", DeviceId="harborgate-${serverId}", Version="1.0.0"`;
}

function authenticationHeaders(serverId: ServerId, token?: string): Record<string, string> {
  if (serverId === "jellyfin") {
    return { Authorization: `${clientHeader(serverId)}${token ? `, Token="${token}"` : ""}` };
  }
  return {
    "X-Emby-Authorization": clientHeader(serverId),
    ...(token ? { "X-Emby-Token": token } : {}),
  };
}

async function parseResponse<T>(serverId: ServerId, response: Response): Promise<T> {
  const text = response.status === 204 || response.headers.get("content-length") === "0" ? "" : await response.text();
  const normalized = text.trim().replace(/^\?+(?=(?:true|false|null)\s*$)/i, "");
  if (!response.ok) {
    const safeDetail = response.status === 401
      ? "Invalid administrator credentials"
      : /^(?:true|false)$/i.test(normalized)
        ? `${MEDIA_SERVERS[serverId].label} returned an invalid proxy response. Verify the server address and API path.`
        : text.slice(0, 180);
    throw new Error(safeDetail || `${MEDIA_SERVERS[serverId].label} request failed (${response.status})`);
  }
  if (!normalized) return undefined as T;
  try {
    return JSON.parse(normalized) as T;
  } catch {
    throw new Error(`${MEDIA_SERVERS[serverId].label} returned an unexpected response. Verify that the server address points directly to the media server.`);
  }
}

async function mediaFetch<T>(serverId: ServerId, token: string, path: string, init?: RequestInit, serverUrl = MEDIA_SERVERS[serverId].url): Promise<T> {
  const response = await fetch(`${serverUrl}${path}`, {
    ...init,
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
      ...authenticationHeaders(serverId, token),
      ...init?.headers,
    },
  });
  return parseResponse<T>(serverId, response);
}

export async function authenticateAt(serverId: ServerId, serverUrl: string, username: string, password: string) {
  const response = await fetch(`${serverUrl}/Users/AuthenticateByName`, {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
    headers: { "Content-Type": "application/json", ...authenticationHeaders(serverId) },
    body: JSON.stringify({ Username: username, Pw: password }),
  });
  const result = await parseResponse<unknown>(serverId, response);
  if (!result || typeof result !== "object" || !("AccessToken" in result) || typeof result.AccessToken !== "string" ||
      !("User" in result) || !result.User || typeof result.User !== "object") {
    throw new Error(`${MEDIA_SERVERS[serverId].label} returned an unexpected authentication response. Verify that the server address points directly to the media server.`);
  }
  const authenticated = result as { AccessToken: string; User: EmbyUser };
  if (!authenticated.User.Policy?.IsAdministrator) throw new Error(`This ${MEDIA_SERVERS[serverId].label} account is not an administrator`);
  return authenticated;
}

export function authenticate(serverId: ServerId, username: string, password: string) {
  return authenticateAt(serverId, MEDIA_SERVERS[serverId].url, username, password);
}

export async function listUsers(serverId: ServerId, token: string, serverUrl?: string) {
  if (serverId === "emby") {
    const result = await mediaFetch<{ Items: EmbyUser[] }>(serverId, token, "/Users/Query", { cache: "no-store", headers: { "Cache-Control": "no-cache" } }, serverUrl);
    return result.Items;
  }
  return mediaFetch<EmbyUser[]>(serverId, token, "/Users", undefined, serverUrl);
}

export const getUser = (serverId: ServerId, token: string, userId: string, serverUrl?: string) =>
  mediaFetch<EmbyUser>(serverId, token, `/Users/${encodeURIComponent(userId)}`, { cache: "no-store", headers: { "Cache-Control": "no-cache" } }, serverUrl);

export async function listLibraries(serverId: ServerId, token: string, serverUrl?: string) {
  if (serverId === "emby") {
    const folders = await mediaFetch<{ Id?: string; Guid?: string; Name?: string; IsUserAccessConfigurable?: boolean }[]>(serverId, token, "/Library/SelectableMediaFolders", undefined, serverUrl);
    return folders
      .filter((folder) => Boolean((folder.Guid || folder.Id) && folder.Name && folder.IsUserAccessConfigurable !== false))
      .map((folder) => ({ id: folder.Guid || folder.Id!, name: folder.Name!, type: "library" }));
  }
  const folders = await mediaFetch<{ ItemId?: string; Id?: string; Name?: string; CollectionType?: string }[]>(serverId, token, "/Library/VirtualFolders", undefined, serverUrl);
  return folders
    .filter((folder) => Boolean((folder.ItemId || folder.Id) && folder.Name))
    .map((folder) => ({ id: folder.ItemId || folder.Id!, name: folder.Name!, type: folder.CollectionType ?? "mixed" }));
}

export async function listFeatures(serverId: ServerId, token: string, serverUrl?: string) {
  const features = await mediaFetch<unknown>(serverId, token, "/Features", undefined, serverUrl);
  return Array.isArray(features) ? features as { Id: string; Name: string; FeatureType?: string }[] : [];
}

export async function createUser(serverId: ServerId, token: string, name: string, password: string, serverUrl?: string) {
  const existingIds = serverId === "emby"
    ? new Set((await listUsers(serverId, token, serverUrl)).map((user) => user.Id))
    : new Set<string>();
  const result = await mediaFetch<unknown>(serverId, token, "/Users/New", {
    method: "POST",
    body: JSON.stringify(serverId === "jellyfin" ? { Name: name, Password: password } : { Name: name }),
  }, serverUrl);
  if (result && typeof result === "object" && "Id" in result && typeof result.Id === "string") {
    return result as EmbyUser;
  }
  if (serverId === "emby") {
    const created = (await listUsers(serverId, token, serverUrl)).find((user) => user.Name === name && !existingIds.has(user.Id));
    if (created) return created;
  }
  throw new Error(`${MEDIA_SERVERS[serverId].label} did not return the created profile`);
}

export async function setUserPassword(serverId: ServerId, token: string, userId: string, password: string, serverUrl?: string) {
  return mediaFetch<void>(serverId, token, `/Users/${encodeURIComponent(userId)}/Password`, {
    method: "POST",
    body: JSON.stringify(serverId === "jellyfin"
      ? { CurrentPw: "", NewPw: password }
      : { NewPw: password, ResetPassword: false }),
  }, serverUrl);
}

export async function updateUser(serverId: ServerId, token: string, user: EmbyUser, name: string, policy: EmbyPolicy, serverUrl?: string) {
  if (name !== user.Name) {
    await mediaFetch<void>(serverId, token, `/Users/${encodeURIComponent(user.Id)}`, {
      method: "POST",
      body: JSON.stringify({ ...user, Name: name }),
    }, serverUrl);
  }
  await setPolicy(serverId, token, user.Id, policy, serverUrl);
}

export const setPolicy = (serverId: ServerId, token: string, userId: string, policy: EmbyPolicy, serverUrl?: string) =>
  mediaFetch<void>(serverId, token, `/Users/${encodeURIComponent(userId)}/Policy`, {
    method: "POST",
    body: JSON.stringify(policy),
  }, serverUrl);

export const deleteUser = (serverId: ServerId, token: string, userId: string, serverUrl?: string) =>
  mediaFetch<void>(serverId, token, `/Users/${encodeURIComponent(userId)}`, { method: "DELETE" }, serverUrl);
