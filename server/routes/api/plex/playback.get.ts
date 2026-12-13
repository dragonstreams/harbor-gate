import { defineHandler } from "nitro";
import { createError, setResponseHeader } from "nitro/h3";
import { listPlexLastPlayback, listPlexShares, resolvePlexPlaybackUrl } from "../../../lib/plex";
import { requireSession } from "../../../lib/session";
import { readData } from "../../../lib/store";

export default defineHandler(async (event) => {
  setResponseHeader(event, "Cache-Control", "no-store, private");
  const { serverId, plexServer, token } = requireSession(event);
  if (serverId !== "plex" || !plexServer) {
    throw createError({ statusCode: 403, statusMessage: "An owned Plex server session is required" });
  }
  const { machineIdentifier, connectionUrls, playbackToken } = plexServer;
  const playbackUrl = await resolvePlexPlaybackUrl(connectionUrls, machineIdentifier);
  if (!playbackUrl) return { lastPlayed: null };

  const [activeShares, data] = await Promise.all([listPlexShares(token, machineIdentifier), readData()]);
  const disabledShares = Object.values(data.plexShares).filter((share) => !share.enabled && share.machineIdentifier === machineIdentifier);
  const accountIds = [...activeShares, ...disabledShares].map((share) => share.invitedId);
  const lastPlayed = await listPlexLastPlayback(playbackUrl, playbackToken, accountIds);
  return { lastPlayed: Object.fromEntries(lastPlayed) };
});
