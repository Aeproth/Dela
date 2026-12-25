import type { SurfacePushDispatcher } from '../push/push-transport.js';
import type { RealtimeWsHub } from '../realtime/ws-hub.js';
import type { AssetRepository } from '../repositories/asset-repository.js';
import type { UserRepository } from '../repositories/user-repository.js';
import type { MediaStorage } from '../storage/media-storage.js';
import type { WsTicketStore } from './ws-ticket-store.js';

export interface AccountDeletionDeps {
  users: UserRepository;
  assets?: AssetRepository;
  storage?: MediaStorage;
  wsHub?: RealtimeWsHub;
  wsTickets?: WsTicketStore;
  surfaceDispatcher?: SurfacePushDispatcher;
}

/**
 * Executes complete GDPR Art. 17 account erasure across SQLite, crash-safe physical media cleanup
 * under `uploads/` (preserving any shared assets still referenced by other users' surviving Panes),
 * live WebSocket sessions, pending WS tickets, and offline friend Android devices (F-09 + DEL 8).
 */
export async function executeAccountDeletion(
  userId: string,
  deps: AccountDeletionDeps,
): Promise<{ deleted: boolean; deletedFiles: number; preservedSharedAssets: number }> {
  const result = deps.users.deleteAccount(userId);
  if (!result.deleted) {
    return { deleted: false, deletedFiles: 0, preservedSharedAssets: 0 };
  }

  // 1. Immediately invalidate pending WS tickets and close all open WebSockets for this user
  deps.wsTickets?.revokeForUser(userId);
  deps.wsHub?.disconnectUser(userId, 'Account deleted');

  // 2. Remove user from surviving shared rooms and notify collaborators on deleted panes
  for (const paneId of result.sharedPaneIds) {
    deps.wsHub?.revokeUserFromPane(paneId, userId, 'Account deleted');
  }
  for (const collab of result.ownedPaneCollaborators) {
    deps.wsHub?.revokeUserFromPane(collab.paneId, collab.userId, 'Pane owner deleted account');
  }

  // 3. Notify friends' devices (WS + offline FCM) that grants involving the deleted account are revoked
  for (const grant of result.revokedGrants) {
    deps.wsHub?.notifyTrustGrantRevoked({
      ...grant,
      reason: 'Account deleted',
    });
    if (
      grant.ownerUserId !== userId &&
      !deps.wsHub?.hasActiveDeviceConnection(grant.ownerUserId, grant.deviceId)
    ) {
      await deps.surfaceDispatcher
        ?.notifyTrustGrantRevoked({
          deviceId: grant.deviceId,
          grantId: grant.grantId,
          reason: 'Account deleted',
        })
        .catch(() => {});
    }
  }

  // 3b. Notify all online friends/pending peers so ghost friend entries disappear immediately
  for (const friendId of result.friendIds) {
    deps.wsHub?.notifyFriendEvent(friendId, 'friend_removed', userId);
  }

  // 4. Crash-safe physical cleanup of unreferenced files queued in `pending_file_deletions`
  let deletedFiles = 0;
  if (deps.storage) {
    if (deps.assets) {
      const drained = await deps.assets.drainPendingFileDeletions(deps.storage);
      deletedFiles = drained.deletedCount;
    } else {
      for (const storageKey of result.storageKeys) {
        try {
          await deps.storage.delete(storageKey);
          deletedFiles += 1;
        } catch {
          // Remains in pending_file_deletions for next startup drain
        }
      }
    }
  }

  return {
    deleted: true,
    deletedFiles,
    preservedSharedAssets: result.preservedSharedAssetIds.length,
  };
}
