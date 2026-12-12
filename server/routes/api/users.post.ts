import { randomUUID } from "node:crypto";
import { defineHandler } from "nitro";
import { createError, readBody } from "nitro/h3";
import { createUser, deleteUser, getUser, listFeatures, listLibraries, listUsers, setPolicy, setUserPassword, updateUser } from "../../lib/media-server";
import { enforceExpirations, withEmbyExpirationLock } from "../../lib/expiration";
import { invitePlexUser, listPlexLibraries, listPlexLibraryIds, listPlexShares, restorePlexShare, revokePlexShare, searchPlexUsers } from "../../lib/plex";
import { requireSession } from "../../lib/session";
import { encryptProfilePassword, profilePasswordKey } from "../../lib/profile-passwords";
import { expirationKey, getExpiration, readData, updateData } from "../../lib/store";
import type { EmbyPolicy } from "../../lib/types";

type RequestBody = {
  operation?: "create" | "update" | "delete" | "notes" | "invite" | "admin";
  id?: string;
  name?: string;
  username?: string;
  password?: string;
  maxSimultaneousStreams?: number;
  admin?: string;
  notes?: string;
  librarySectionIds?: number[];
  invitedId?: number;
  expiration?: string | null;
  reactivate?: boolean;
  policy?: EmbyPolicy;
};

function cleanExpiration(value: string | null | undefined) {
  if (!value) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) throw createError({ statusCode: 400, statusMessage: "Invalid expiration date" });
  return date.toISOString();
}

async function validateFolderPolicy(serverId: "emby" | "jellyfin", token: string, serverUrl: string, policy?: EmbyPolicy) {
  if (policy?.EnableAllFolders !== false) return { EnableAllFolders: true, EnabledFolders: [] as string[], ExcludedSubFolders: [] as string[] };
  if (!Array.isArray(policy.EnabledFolders)) {
    throw createError({ statusCode: 400, statusMessage: "Choose at least one library" });
  }
  const selected = [...new Set(policy.EnabledFolders)];
  if (!selected.length || selected.some((id) => typeof id !== "string" || !id || id.length > 100)) {
    throw createError({ statusCode: 400, statusMessage: "Choose at least one library" });
  }
  const available = await listLibraries(serverId, token, serverUrl);
  const availableIds = new Set(available.map((library) => library.id));
  if (selected.some((id) => !availableIds.has(id))) {
    throw createError({ statusCode: 400, statusMessage: "One or more selected libraries are unavailable" });
  }
  return { EnableAllFolders: false, EnabledFolders: selected, ExcludedSubFolders: [] as string[] };
}

export default defineHandler(async (event) => {
  const session = requireSession(event, true);
  const { serverId, serverUrl, token } = session;
  const body = await readBody<RequestBody>(event);
  const name = body?.name?.trim();

  if (body?.operation === "admin" && serverId === "emby") {
    const { id, admin } = body;
    if (typeof id !== "string" || !/^[a-zA-Z0-9_-]{1,80}$/.test(id) || typeof admin !== "string" || admin.trim().length > 100) {
      throw createError({ statusCode: 400, statusMessage: "Invalid profile or admin name" });
    }
    const user = await getUser(serverId, token, id, serverUrl);
    if (!user?.Policy || user.Id !== id || user.Policy.IsAdministrator) {
      throw createError({ statusCode: 403, statusMessage: "This Emby profile cannot be changed here" });
    }
    await updateData((data) => {
      const previous = getExpiration(data, serverId, id);
      data.expirations[expirationKey(serverId, id)] = { expiresAt: null, disabledByHarborGate: false, ...previous, adminName: admin.trim() };
    });
    return { ok: true };
  }

  if (body?.operation === "notes") {
    if (!body.id || body.id.length > 80 || typeof body.notes !== "string" || body.notes.length > 100) {
      throw createError({ statusCode: 400, statusMessage: "Notes must be 100 characters or fewer" });
    }
    const scope = serverId === "plex" ? session.machineIdentifier : undefined;
    if (serverId === "plex") {
      if (!scope) throw createError({ statusCode: 400, statusMessage: "Plex server identity is missing" });
      const active = await listPlexShares(token, scope);
      const stored = await readData();
      if (!active.some((share) => share.invitedId === body.id) && !stored.plexShares[`${scope}:${body.id}`]) {
        throw createError({ statusCode: 404, statusMessage: "Plex shared user not found" });
      }
    } else {
      const users = await listUsers(serverId, token, serverUrl);
      if (!users.some((user) => user.Id === body.id)) throw createError({ statusCode: 404, statusMessage: "User profile not found" });
    }
    await updateData((data) => {
      const previous = getExpiration(data, serverId, body.id!, scope);
      data.expirations[expirationKey(serverId, body.id!, scope)] = {
        expiresAt: previous?.expiresAt ?? null,
        disabledByHarborGate: previous?.disabledByHarborGate ?? false,
        adminName: previous?.adminName,
        notes: body.notes!.trim(),
      };
    });
    return { ok: true };
  }

  if (serverId === "plex") {
    if (!session.machineIdentifier) throw createError({ statusCode: 400, statusMessage: "Plex server identity is missing" });
    const machineIdentifier = session.machineIdentifier;

    if (body?.operation === "invite") {
      const username = body.username?.trim() ?? "";
      const librarySectionIds = [...new Set(body.librarySectionIds ?? [])];
      if (!/^[A-Za-z0-9._-]{1,100}$/.test(username)) {
        throw createError({ statusCode: 400, statusMessage: "Enter a valid Plex username" });
      }
      if (!Number.isInteger(body.invitedId) || body.invitedId! < 1) {
        throw createError({ statusCode: 400, statusMessage: "Select a Plex account from the search results" });
      }
      if (!librarySectionIds.length || librarySectionIds.some((id) => !Number.isInteger(id) || id < 1)) {
        throw createError({ statusCode: 400, statusMessage: "Choose at least one Plex library" });
      }
      const matchingUser = (await searchPlexUsers(token, username)).find((user) => user.id === body.invitedId && user.username.toLowerCase() === username.toLowerCase());
      if (!matchingUser) throw createError({ statusCode: 400, statusMessage: "The selected Plex account is no longer available" });
      const availableLibraries = await listPlexLibraries(token, machineIdentifier);
      const availableIds = new Set(availableLibraries.map((library) => library.id));
      if (librarySectionIds.some((id) => !availableIds.has(id))) {
        throw createError({ statusCode: 400, statusMessage: "One or more selected Plex libraries are unavailable" });
      }
      const before = await listPlexShares(token, machineIdentifier);
      if (before.some((share) => share.name.toLowerCase() === username.toLowerCase())) {
        throw createError({ statusCode: 409, statusMessage: "That Plex username already has managed library access" });
      }
      const invitation = await invitePlexUser(token, machineIdentifier, matchingUser, librarySectionIds);
      const previousIds = new Set(before.map((share) => share.id));
      let invited = invitation;
      for (let attempt = 0; !invited && attempt < 4; attempt += 1) {
        if (attempt) await new Promise((resolve) => setTimeout(resolve, 500));
        invited = (await listPlexShares(token, machineIdentifier)).find((share) =>
          !previousIds.has(share.id) || share.name.toLowerCase() === username.toLowerCase()) ?? null;
      }
      if (!invited) {
        throw createError({ statusCode: 502, statusMessage: "Plex did not create the managed library invitation" });
      }
      const expiration = cleanExpiration(body.expiration);
      await updateData((data) => {
        data.plexShares[`${machineIdentifier}:${invited.invitedId}`] = {
          machineIdentifier,
          invitedId: invited.invitedId,
          name: invited.name,
          email: invited.email,
          librarySectionIds,
          enabled: true,
        };
        if (expiration) {
          data.expirations[expirationKey(serverId, invited.invitedId, machineIdentifier)] = { expiresAt: expiration, disabledByHarborGate: false };
        }
      });
      return { ok: true };
    }

    if (body?.operation !== "update" || !body.id) {
      throw createError({ statusCode: 400, statusMessage: "Invalid Plex shared-user changes" });
    }
    const key = `${machineIdentifier}:${body.id}`;

    if (typeof body.policy?.IsDisabled !== "boolean") {
      if (!Object.prototype.hasOwnProperty.call(body, "expiration")) {
        throw createError({ statusCode: 400, statusMessage: "Enter a Plex expiration date" });
      }
      const expiration = cleanExpiration(body.expiration);
      const stored = await readData();
      const oldRecord = getExpiration(stored, serverId, body.id, machineIdentifier);
      const shouldReactivate = Boolean(oldRecord?.disabledByHarborGate && (!expiration || new Date(expiration).getTime() > Date.now()));
      if (shouldReactivate) {
        const share = stored.plexShares[key];
        if (!share) throw createError({ statusCode: 404, statusMessage: "The previous Plex library permissions were not found" });
        await restorePlexShare(token, machineIdentifier, share.invitedId, share.librarySectionIds);
      }
      await updateData((data) => {
        data.expirations[expirationKey(serverId, body.id!, machineIdentifier)] = { ...oldRecord, expiresAt: expiration, disabledByHarborGate: false };
        if (shouldReactivate) {
          data.plexShares[key] = { ...data.plexShares[key], enabled: true };
          data.events.unshift({ id: randomUUID(), serverId, serverScope: machineIdentifier, userId: body.id!, userName: name || stored.plexShares[key]?.name || "Plex user", occurredAt: new Date().toISOString(), action: "reactivated" });
        }
      });
      await enforceExpirations(serverId, token, serverUrl, machineIdentifier);
      return { ok: true };
    }

    const activeShares = await listPlexShares(token, machineIdentifier);
    const activeShare = activeShares.find((share) => share.invitedId === body.id);
    if (body.policy.IsDisabled) {
      if (!activeShare) return { ok: true };
      const librarySectionIds = activeShare.librarySectionIds.length
        ? activeShare.librarySectionIds
        : await listPlexLibraryIds(token, machineIdentifier);
      if (!librarySectionIds.length) throw createError({ statusCode: 502, statusMessage: "Plex did not return the libraries required to restore this share later" });
      await revokePlexShare(token, machineIdentifier, activeShare.id);
      await updateData((data) => {
        data.plexShares[key] = {
          machineIdentifier,
          invitedId: activeShare.invitedId,
          name: activeShare.name,
          email: activeShare.email,
          librarySectionIds,
          enabled: false,
        };
      });
    } else {
      if (activeShare) return { ok: true };
      const record = (await readData()).plexShares[key];
      if (!record) throw createError({ statusCode: 404, statusMessage: "The previous Plex share permissions were not found" });
      await restorePlexShare(token, machineIdentifier, record.invitedId, record.librarySectionIds);
      await updateData((data) => { data.plexShares[key] = { ...record, enabled: true }; });
    }
    return { ok: true };
  }

  if (body?.operation === "create") {
    if (!name || name.length > 100) throw createError({ statusCode: 400, statusMessage: "Enter a username" });
    const password = body.password ?? "";
    if (password.length < 4 || password.length > 200) throw createError({ statusCode: 400, statusMessage: "Password must be between 4 and 200 characters" });
    const streamLimit = body.maxSimultaneousStreams;
    if (!Number.isInteger(streamLimit) || streamLimit! < 1 || streamLimit! > 100) {
      throw createError({ statusCode: 400, statusMessage: "Maximum simultaneous streams must be between 1 and 100" });
    }
    const adminName = body.admin?.trim() ?? "";
    if (adminName.length > 100) throw createError({ statusCode: 400, statusMessage: "Admin name is too long" });
    const expiration = cleanExpiration(body.expiration);
    const folderPolicy = await validateFolderPolicy(serverId, token, serverUrl, body.policy);
    let traktFeatureIds: string[] = [];
    if (serverId === "emby") {
      const features = await listFeatures(serverId, token, serverUrl).catch(() => []);
      traktFeatureIds = features
        .filter((feature) => `${feature.Name} ${feature.Id}`.toLowerCase().includes("trakt"))
        .map((feature) => feature.Id);
    }
    const created = await createUser(serverId, token, name, password, serverUrl);
    try {
      if (serverId === "emby") await setUserPassword(serverId, token, created.Id, password, serverUrl);
      const currentUser = await getUser(serverId, token, created.Id, serverUrl);
      await setPolicy(serverId, token, created.Id, {
        ...currentUser.Policy,
        IsAdministrator: false,
        IsDisabled: false,
        ...(serverId === "emby" ? { SimultaneousStreamLimit: streamLimit } : { MaxActiveSessions: streamLimit }),
        EnableContentDownloading: false,
        EnableSyncTranscoding: false,
        EnablePublicSharing: false,
        EnableLiveTvAccess: false,
        EnableLiveTvManagement: false,
        ...folderPolicy,
        ...(traktFeatureIds.length ? { RestrictedFeatures: [...new Set([...(currentUser.Policy?.RestrictedFeatures ?? []), ...traktFeatureIds])] } : {}),
      }, serverUrl);
      if (!folderPolicy.EnableAllFolders) {
        const savedUser = await getUser(serverId, token, created.Id, serverUrl);
        const savedFolders = new Set(savedUser.Policy?.EnabledFolders ?? []);
        if (savedUser.Policy?.EnableAllFolders !== false || folderPolicy.EnabledFolders.some((id) => !savedFolders.has(id))) {
          throw createError({ statusCode: 502, statusMessage: `${serverId === "emby" ? "Emby" : "Jellyfin"} did not apply the selected library access` });
        }
      }
      const passwordScope = profilePasswordKey(serverId, serverUrl, created.Id);
      const encryptedPassword = await encryptProfilePassword(password, passwordScope);
      await updateData((data) => {
        data.profilePasswords[passwordScope] = encryptedPassword;
        if (expiration || adminName) {
          data.expirations[expirationKey(serverId, created.Id)] = { expiresAt: expiration, disabledByHarborGate: false, adminName };
        }
      });
      await enforceExpirations(serverId, token, serverUrl);
      return { ok: true };
    } catch (error) {
      await deleteUser(serverId, token, created.Id, serverUrl).catch(() => undefined);
      await updateData((data) => { delete data.profilePasswords[profilePasswordKey(serverId, serverUrl, created.Id)]; }).catch(() => undefined);
      throw error;
    }
  }

  if (!body?.id || body.id.length > 80) throw createError({ statusCode: 400, statusMessage: "Invalid user profile" });
  const users = await listUsers(serverId, token, serverUrl);
  const user = users.find((candidate) => candidate.Id === body.id);
  if (!user) throw createError({ statusCode: 404, statusMessage: "User profile not found" });
  if (user.Policy?.IsAdministrator) throw createError({ statusCode: 403, statusMessage: "Administrator profiles cannot be changed here" });

  if (body.operation === "delete") {
    await deleteUser(serverId, token, user.Id, serverUrl);
    await updateData((data) => {
      delete data.profilePasswords[profilePasswordKey(serverId, serverUrl, user.Id)];
      delete data.expirations[expirationKey(serverId, user.Id)];
      if (serverId === "emby") delete data.expirations[user.Id];
    });
    return { ok: true };
  }

  if (body.operation === "update") {
    if (!name || name.length > 100 || !body.policy) throw createError({ statusCode: 400, statusMessage: "Invalid profile changes" });
    const streamLimit = body.maxSimultaneousStreams;
    if (streamLimit !== undefined && (!Number.isInteger(streamLimit) || streamLimit < 1 || streamLimit > 100)) {
      throw createError({ statusCode: 400, statusMessage: "Maximum simultaneous connections must be between 1 and 100" });
    }
    const policy = body.policy;
    const save = async () => {
      const oldRecord = getExpiration(await readData(), serverId, user.Id);
      const expiration = cleanExpiration(serverId === "emby" && body.expiration === undefined ? oldRecord?.expiresAt : body.expiration);
      const adminName = body.admin === undefined ? oldRecord?.adminName ?? "" : body.admin.trim();
      if (adminName.length > 100) throw createError({ statusCode: 400, statusMessage: "Admin name is too long" });
      const current = serverId === "emby" ? await getUser(serverId, token, user.Id, serverUrl) : user;
      if (!current?.Policy && serverId === "emby") throw createError({ statusCode: 502, statusMessage: "Emby did not return the current account policy. No access changes were saved." });
      if (current.Policy?.IsAdministrator) throw createError({ statusCode: 403, statusMessage: "Administrator profiles cannot be changed here" });
      const expired = expiration !== null && Date.parse(expiration) <= Date.now();
      const embyDisabled = current.Policy?.IsDisabled === true || user.Policy?.IsDisabled === true;
      const explicitlyEnabling = serverId === "emby" && (body.reactivate === true || (policy.IsDisabled === false && embyDisabled));
      if (explicitlyEnabling && expired) {
        throw createError({ statusCode: 409, statusMessage: "Set a future expiration date or clear it before reactivating this Emby account" });
      }
      const shouldReactivate = serverId === "emby"
        ? !expired && (explicitlyEnabling || (body.reactivate !== false && embyDisabled && Boolean(oldRecord?.disabledByHarborGate)))
        : Boolean(oldRecord?.disabledByHarborGate && expiration && !expired);
      const foldersUnchanged = serverId === "emby" && (policy.EnableAllFolders === undefined || (
        policy.EnableAllFolders === current.Policy?.EnableAllFolders &&
        JSON.stringify(policy.EnabledFolders ?? []) === JSON.stringify(current.Policy?.EnabledFolders ?? [])
      ));
      const folderPolicy = foldersUnchanged
        ? { EnableAllFolders: current.Policy?.EnableAllFolders, EnabledFolders: current.Policy?.EnabledFolders, ExcludedSubFolders: current.Policy?.ExcludedSubFolders }
        : await validateFolderPolicy(serverId, token, serverUrl, policy);
      const nextPolicy = {
        ...current.Policy,
        ...policy,
        ...folderPolicy,
        IsAdministrator: false,
        ...(streamLimit === undefined ? {} : serverId === "emby" ? { SimultaneousStreamLimit: streamLimit } : { MaxActiveSessions: streamLimit }),
      };
      const reactivatingEmby = shouldReactivate && serverId === "emby";
      if (shouldReactivate) nextPolicy.IsDisabled = false;
      if (reactivatingEmby) nextPolicy.InvalidLoginAttemptCount = 0;
      await updateUser(serverId, token, current, name, nextPolicy, serverUrl).catch((error) => {
        if (!reactivatingEmby) throw error;
        throw createError({ statusCode: 502, statusMessage: "Emby did not acknowledge the profile update. Check the Emby server log before retrying." });
      });
      let failedLoginAttemptsRemain = false;
      if (reactivatingEmby) {
        const [saved, accounts] = await Promise.all([
          getUser(serverId, token, user.Id, serverUrl),
          listUsers(serverId, token, serverUrl),
        ]).catch(() => {
          throw createError({ statusCode: 502, statusMessage: "The update was sent, but HarborGate could not read back the Emby account. Check its status directly in Emby." });
        });
        const listed = accounts.find((account) => account.Id === user.Id);
        if (!saved?.Policy || !listed?.Policy) {
          throw createError({ statusCode: 502, statusMessage: "Emby did not return the account policy for verification. Reactivation was not confirmed." });
        }
        if (saved.Policy.IsDisabled === true) {
          throw createError({ statusCode: 502, statusMessage: "Emby still reports the account as disabled after the policy update. Check the Emby server log for that attempt." });
        }
        if (listed.Policy.IsDisabled === true) {
          throw createError({ statusCode: 502, statusMessage: "Emby shows the account enabled in its profile but disabled in its user list. Reactivation was not confirmed." });
        }
        // Keep the renewed expiration once access is enabled, even if Emby retains its failed-login counter.
        failedLoginAttemptsRemain = (saved.Policy.InvalidLoginAttemptCount ?? 0) > 0 || (listed.Policy.InvalidLoginAttemptCount ?? 0) > 0;
      }
      await updateData((data) => {
        const latest = getExpiration(data, serverId, user.Id);
        const disabledByHarborGate = serverId === "emby" && !shouldReactivate &&
          latest?.expiresAt === expiration && latest.disabledByHarborGate;
        data.expirations[expirationKey(serverId, user.Id)] = { ...latest, expiresAt: expiration, disabledByHarborGate, adminName };
        if (serverId === "emby") delete data.expirations[user.Id];
        if (shouldReactivate) {
          data.events.unshift({ id: randomUUID(), serverId, userId: user.Id, userName: name, occurredAt: new Date().toISOString(), action: "reactivated" });
        }
      });
      return serverId === "emby" ? { ok: true, reactivated: shouldReactivate, failedLoginAttemptsRemain } : { ok: true };
    };
    const result = serverId === "emby" ? await withEmbyExpirationLock(user.Id, save) : await save();
    await enforceExpirations(serverId, token, serverUrl);
    return result;
  }

  throw createError({ statusCode: 400, statusMessage: "Unsupported operation" });
});
