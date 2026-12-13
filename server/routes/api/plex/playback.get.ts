import { defineHandler } from "nitro";
import { createError, setResponseHeader } from "nitro/h3";
import { listPlexLastPlayback, listPlexShares } from "../../../lib/plex";
import { requireSession } from "../../../lib/session";
import { readData } from "../../../lib/store";

export default defineHandler(async (event) => {
  setResponseHeader(event, "Cache-Control", "no-store, private");
  const { serverId, machineIdentifier, serverUrl, token } = requireSession(event);
  if (serverId !== "plex" || !machineIdentifier) {
    throw createError({ statusCode: 403, statusMessage: "An owned Plex server session is required" });
  }
  const [activeShares, data] = await Promise.all([listPlexShares(token, machineIdentifier), readData()]);
  const disabledShares = Object.values(data.plexShares).filter((share) => !share.enabled && share.machineIdentifier === machineIdentifier);
  const accountIds = [...activeShares, ...disabledShares].map((share) => share.invitedId);
  const lastPlayed = await listPlexLastPlayback(serverUrl, token, accountIds);
  return { lastPlayed: Object.fromEntries(lastPlayed) };
});
