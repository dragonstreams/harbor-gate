import { randomUUID } from "node:crypto";
import { getUser, listUsers, setPolicy } from "./media-server";
import { listPlexLibraryIds, listPlexShares, revokePlexShare } from "./plex";
import { expirationKey, getExpiration, readData, updateData } from "./store";
import type { ServerId } from "./types";

const running = new Set<string>();
const embyUpdates = new Map<string, Promise<void>>();

export async function withEmbyExpirationLock<T>(userId: string, update: () => Promise<T>): Promise<T> {
  const previous = embyUpdates.get(userId) ?? Promise.resolve();
  let release!: () => void;
  const turn = new Promise<void>((resolve) => { release = resolve; });
  embyUpdates.set(userId, turn);
  await previous;
  try {
    return await update();
  } finally {
    if (embyUpdates.get(userId) === turn) embyUpdates.delete(userId);
    release();
  }
}

export async function enforceExpirations(serverId: ServerId, token: string, serverUrl?: string, machineIdentifier?: string) {
  const connectionKey = `${serverId}:${machineIdentifier ?? serverUrl ?? "default"}`;
  if (running.has(connectionKey)) return;
  running.add(connectionKey);
  try {
    if (serverId === "plex") {
      if (!serverUrl || !machineIdentifier) return;
      const [data, shares] = await Promise.all([readData(), listPlexShares(token, machineIdentifier)]);
      for (const share of shares) {
        const record = getExpiration(data, serverId, share.invitedId, machineIdentifier);
        if (!record?.expiresAt || new Date(record.expiresAt).getTime() > Date.now()) continue;
        const librarySectionIds = share.librarySectionIds.length
          ? share.librarySectionIds
          : await listPlexLibraryIds(token, machineIdentifier);
        if (!librarySectionIds.length) continue;
        await revokePlexShare(token, machineIdentifier, share.id);
        await updateData((next) => {
          next.expirations[expirationKey(serverId, share.invitedId, machineIdentifier)] = { ...record, disabledByHarborGate: true };
          next.plexShares[`${machineIdentifier}:${share.invitedId}`] = {
            machineIdentifier,
            invitedId: share.invitedId,
            name: share.name,
            email: share.email,
            librarySectionIds,
            enabled: false,
          };
          next.events.unshift({ id: randomUUID(), serverId, serverScope: machineIdentifier, userId: share.invitedId, userName: share.name, occurredAt: new Date().toISOString(), action: "expired" });
        });
      }
      return;
    }

    const [data, users] = await Promise.all([readData(), listUsers(serverId, token, serverUrl)]);
    const now = Date.now();
    for (const user of users) {
      const record = getExpiration(data, serverId, user.Id);
      if (!record?.expiresAt || !(Date.parse(record.expiresAt) <= now) || user.Policy?.IsDisabled) continue;
      if (serverId === "emby" && record.disabledByHarborGate) continue;
      const expire = async () => {
        // Recheck under the same lock used by Emby renewals and other expiration runs.
        const latest = serverId === "emby" ? getExpiration(await readData(), serverId, user.Id) : record;
        if (!latest?.expiresAt || !(Date.parse(latest.expiresAt) <= Date.now())) return;
        // An Emby admin may have explicitly re-enabled the account after this expiration ran.
        if (serverId === "emby" && latest.disabledByHarborGate) return;
        const current = serverId === "emby" ? await getUser(serverId, token, user.Id, serverUrl) : user;
        if (serverId === "emby" && (!current?.Policy || current.Policy.IsAdministrator || current.Policy.IsDisabled)) return;
        await setPolicy(serverId, token, user.Id, { ...current.Policy, IsDisabled: true }, serverUrl);
        if (serverId === "emby" && (await getUser(serverId, token, user.Id, serverUrl))?.Policy?.IsDisabled !== true) return;
        await updateData((next) => {
          next.expirations[expirationKey(serverId, user.Id)] = { ...getExpiration(next, serverId, user.Id), expiresAt: latest.expiresAt, disabledByHarborGate: true };
          if (serverId === "emby") delete next.expirations[user.Id];
          next.events.unshift({ id: randomUUID(), serverId, userId: user.Id, userName: user.Name, occurredAt: new Date().toISOString(), action: "expired" });
        });
      };
      if (serverId === "emby") await withEmbyExpirationLock(user.Id, expire);
      else await expire();
    }
  } finally {
    running.delete(connectionKey);
  }
}
