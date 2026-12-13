import { defineHandler } from "nitro";
import { createError, setResponseHeader } from "nitro/h3";
import { enforceExpirations } from "../../lib/expiration";
import { listLibraries, listUsers, MEDIA_SERVERS } from "../../lib/media-server";
import { listPlexShares, plexShareUser } from "../../lib/plex";
import { profilePasswordKey } from "../../lib/profile-passwords";
import { requireSession } from "../../lib/session";
import { getExpiration, readData, updateData } from "../../lib/store";

export default defineHandler(async (event) => {
  setResponseHeader(event, "Cache-Control", "no-store, private");
  const session = requireSession(event);
  let users;
  let data;
  let mediaLibraries: { id: string; name: string; type: string }[] = [];
  if (session.serverId === "plex") {
    const { token, serverUrl, machineIdentifier } = session;
    if (!machineIdentifier) throw new Error("Plex server identity is missing from this session");
    const activeShares = await enforceExpirations("plex", token, serverUrl, machineIdentifier)
      .then(() => listPlexShares(token, machineIdentifier))
      .catch(() => {
        throw createError({ statusCode: 502, statusMessage: "Connected to Plex, but Plex cloud sharing could not be loaded. Refresh HarborGate to retry." });
      });
    data = await updateData((current) => {
      for (const share of activeShares) {
        current.plexShares[`${session.machineIdentifier}:${share.invitedId}`] = {
          machineIdentifier: session.machineIdentifier!,
          invitedId: share.invitedId,
          name: share.name,
          email: share.email,
          librarySectionIds: share.librarySectionIds,
          enabled: true,
        };
      }
    });
    const activeIds = new Set(activeShares.map((share) => share.invitedId));
    const disabledShares = Object.values(data.plexShares).filter((share) => share.machineIdentifier === session.machineIdentifier && !share.enabled && !activeIds.has(share.invitedId));
    users = [
      ...activeShares.map((share) => plexShareUser(share)),
      ...disabledShares.map((share) => plexShareUser({ id: share.invitedId, invitedId: share.invitedId, name: share.name, email: share.email, librarySectionIds: share.librarySectionIds }, true)),
    ];
  } else {
    await enforceExpirations(session.serverId, session.token, session.serverUrl);
    [users, mediaLibraries, data] = await Promise.all([
      listUsers(session.serverId, session.token, session.serverUrl),
      listLibraries(session.serverId, session.token, session.serverUrl),
      readData(),
    ]);
  }
  const server = MEDIA_SERVERS[session.serverId];
  return {
    adminName: session.adminName,
    csrf: session.csrf,
    serverId: session.serverId,
    serverLabel: server.label,
    serverHostname: new URL(session.serverUrl).host,
    isMaster: process.env.HARBORGATE_MODE !== "child",
    users: users.map((user) => {
      const expiration = getExpiration(data, session.serverId, user.Id, session.serverId === "plex" ? session.machineIdentifier : undefined);
      const hasSavedPassword = session.serverId !== "plex" && !user.Policy?.IsAdministrator && Boolean(user.HasPassword && data.profilePasswords[profilePasswordKey(session.serverId, session.serverUrl, user.Id)]);
      const expirationApplied = session.serverId === "emby" && Boolean(expiration?.disabledByHarborGate);
      return { ...user, hasSavedPassword, expirationApplied, expiration: expiration?.expiresAt ?? null, admin: expiration?.adminName ?? "", notes: expiration?.notes ?? "" };
    }),
    events: data.events.filter((item) =>
      (item.serverId ?? "emby") === session.serverId &&
      (session.serverId !== "plex" || item.serverScope === session.machineIdentifier)),
    mediaLibraries,
  };
});
