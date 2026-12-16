/**
 * In-memory multi-device group harness for unit/integration tests.
 *
 * Every device has its OWN stores (group membership, sender keys). Membership
 * reaches a device only through the fake server's GET /groups + /members via
 * GroupSyncService — never by seeding another user's rows (TST-02 / BUG-01).
 * 1:1 control traffic is delivered with the authenticated sender context the
 * real inbound processor would compute.
 */
import type { GroupListPage, GroupMember, GroupSummary, GroupsApi } from "@/lib/api/groups-api";
import { MemoryGroupStore } from "@/lib/db/group-store";
import { MemorySenderKeyStore } from "@/lib/db/sender-key-store";
import {
  GroupSenderKeyService,
  type ControlIngestOutcome,
  type ControlPlaintextContext,
  type GroupSenderKeyServiceDeps,
} from "@/lib/session/group-sender-key-service";
import { GroupSyncService } from "@/lib/session/group-sync-service";
import type { SenderKeyShareLog } from "@/lib/session/sender-key-share-log";

export type HarnessDevice = {
  name: string;
  userId: string;
  deviceId: string;
  groupStore: MemoryGroupStore;
  keyStore: MemorySenderKeyStore;
  keys: GroupSenderKeyService;
  sync: GroupSyncService;
  /** Group ciphertext envelopes the fake server fanned out to this device. */
  inbox: { groupId: string; senderUserId: string; senderDeviceId: string; ciphertextBase64: string }[];
  /** Outcomes of 1:1 control messages this device received. */
  controlLog: { from: string; outcome: ControlIngestOutcome; plaintext: string }[];
};

type ServerGroup = {
  id: string;
  createdByUserId: string;
  createdAt: number;
  lastActivityAt: number;
  members: Map<string, { role: string; joinedAt: number; leftAt: number | null; username: string }>;
};

export class FakeGroupServer {
  now = 50_000_000;
  readonly groups = new Map<string, ServerGroup>();
  readonly devicesByUser = new Map<string, string[]>();
  readonly devices = new Map<string, HarnessDevice>();
  /**
   * 1:1 deliveries are queued (like a real relay) and delivered by flushDirect();
   * set true only for tests that need synchronous delivery.
   */
  autoDeliver = false;
  readonly pendingDirect: { from: HarnessDevice; toDeviceId: string; plaintext: string }[] = [];
  /** Devices whose 1:1 posts fail (relay unreachable from that phone). */
  readonly directDown = new Set<string>();

  clock = () => this.now;

  addDevice(
    name: string,
    userId?: string,
    opts?: {
      shareLog?: SenderKeyShareLog;
      shouldShareWith?: (groupId: string, userId: string) => Promise<boolean>;
      /** Extra sender-key deps (membership-head / identity hooks) for focused tests. */
      keyDeps?: Pick<GroupSenderKeyServiceDeps, "onPeerMembershipHead" | "checkMemberIdentity">;
    },
  ): HarnessDevice {
    const uid = userId ?? crypto.randomUUID();
    const deviceId = crypto.randomUUID();
    const groupStore = new MemoryGroupStore();
    const keyStore = new MemorySenderKeyStore();
    const dev = {
      name,
      userId: uid,
      deviceId,
      groupStore,
      keyStore,
      inbox: [],
      controlLog: [],
    } as unknown as HarnessDevice;
    const keys = new GroupSenderKeyService({
      store: keyStore,
      groupStore,
      groupsApi: this.apiFor(dev),
      localUserId: uid,
      localDeviceId: deviceId,
      clock: this.clock,
      listMemberDevices: async (u) =>
        (this.devicesByUser.get(u) ?? []).map((d) => ({ deviceId: d })),
      distribute: async ({ recipientDeviceId, plaintext }) => {
        if (this.directDown.has(deviceId)) throw new Error("network down");
        if (this.autoDeliver) await this.deliverDirect(dev, recipientDeviceId, plaintext);
        else this.pendingDirect.push({ from: dev, toDeviceId: recipientDeviceId, plaintext });
      },
      resolveUsername: async () => name,
      ...(opts?.shareLog ? { shareLog: opts.shareLog } : {}),
      ...(opts?.shouldShareWith ? { shouldShareWith: opts.shouldShareWith } : {}),
      ...(opts?.keyDeps ?? {}),
    });
    const sync = new GroupSyncService({
      groupsApi: this.apiFor(dev),
      groupStore,
      senderKeys: keys,
      localUserId: () => uid,
      clock: this.clock,
    });
    keys.setMembershipRefresher(async (gid) => {
      await sync.syncGroup(gid);
    });
    dev.keys = keys;
    dev.sync = sync;
    this.devices.set(deviceId, dev);
    this.devicesByUser.set(uid, [...(this.devicesByUser.get(uid) ?? []), deviceId]);
    return dev;
  }

  async deliverDirect(from: HarnessDevice, toDeviceId: string, plaintext: string) {
    const target = this.devices.get(toDeviceId);
    if (!target) return;
    const ctx: ControlPlaintextContext = {
      senderUserId: from.userId,
      senderDeviceId: from.deviceId,
      channel: "direct",
    };
    const outcome = await target.keys.ingestControlPlaintextDetailed(plaintext, ctx);
    target.controlLog.push({ from: from.name, outcome, plaintext });
  }

  async flushDirect() {
    while (this.pendingDirect.length) {
      const next = this.pendingDirect.shift()!;
      await this.deliverDirect(next.from, next.toDeviceId, next.plaintext);
    }
  }

  createGroup(creator: HarnessDevice, memberUserIds: string[]): string {
    const id = crypto.randomUUID();
    const members = new Map<string, { role: string; joinedAt: number; leftAt: number | null; username: string }>();
    members.set(creator.userId, { role: "admin", joinedAt: this.now, leftAt: null, username: creator.name });
    for (const u of memberUserIds) {
      members.set(u, { role: "member", joinedAt: this.now, leftAt: null, username: this.nameOf(u) });
    }
    this.groups.set(id, {
      id,
      createdByUserId: creator.userId,
      createdAt: this.now,
      lastActivityAt: this.now,
      members,
    });
    return id;
  }

  removeMember(groupId: string, userId: string) {
    const m = this.groups.get(groupId)!.members.get(userId)!;
    m.leftAt = ++this.now;
  }

  addMember(groupId: string, userId: string) {
    const g = this.groups.get(groupId)!;
    g.members.set(userId, { role: "member", joinedAt: ++this.now, leftAt: null, username: this.nameOf(userId) });
  }

  private nameOf(userId: string): string {
    for (const d of this.devices.values()) if (d.userId === userId) return d.name;
    return userId.slice(0, 8);
  }

  private isActive(groupId: string, userId: string): boolean {
    const m = this.groups.get(groupId)?.members.get(userId);
    return !!m && m.leftAt == null;
  }

  private summary(g: ServerGroup, userId: string): GroupSummary {
    return {
      id: g.id,
      encryptedMetadataBase64: null,
      createdByUserId: g.createdByUserId,
      createdAt: new Date(g.createdAt).toISOString(),
      lastActivityAt: new Date(g.lastActivityAt).toISOString(),
      memberCount: [...g.members.values()].filter((m) => m.leftAt == null).length,
      myRole: g.members.get(userId)?.role ?? "member",
    };
  }

  apiFor(dev: { userId: string; deviceId: string }): GroupsApi {
    const server = this;
    const forbidden = () => Object.assign(new Error("Not a member"), { status: 403 });
    return {
      async listMine(): Promise<GroupListPage> {
        const items = [...server.groups.values()]
          .filter((g) => server.isActive(g.id, dev.userId))
          .map((g) => server.summary(g, dev.userId));
        return { items, nextCursor: null };
      },
      async listMembers(groupId: string): Promise<GroupMember[]> {
        if (!server.isActive(groupId, dev.userId)) throw forbidden();
        return [...server.groups.get(groupId)!.members.entries()].map(([userId, m]) => ({
          userId,
          username: m.username,
          role: m.role,
          joinedAt: new Date(m.joinedAt).toISOString(),
          leftAt: m.leftAt == null ? null : new Date(m.leftAt).toISOString(),
        }));
      },
      async send(groupId: string, body: { messageType: number; ciphertextBase64: string }) {
        if (!server.isActive(groupId, dev.userId)) throw forbidden();
        const g = server.groups.get(groupId)!;
        const ids: string[] = [];
        for (const [userId, m] of g.members) {
          if (m.leftAt != null) continue;
          for (const d of server.devicesByUser.get(userId) ?? []) {
            if (d === dev.deviceId) continue;
            server.devices.get(d)?.inbox.push({
              groupId,
              senderUserId: dev.userId,
              senderDeviceId: dev.deviceId,
              ciphertextBase64: body.ciphertextBase64,
            });
            ids.push(crypto.randomUUID());
          }
        }
        return { groupId, fanOutCount: ids.length, envelopeIds: ids };
      },
    } as unknown as GroupsApi;
  }

  /** Decrypt the latest group envelope in `dev`'s inbox from `sender`. */
  async readLatestFrom(dev: HarnessDevice, sender: HarnessDevice) {
    const env = [...dev.inbox].reverse().find((e) => e.senderDeviceId === sender.deviceId);
    if (!env) return "no_envelope" as const;
    return dev.keys.tryDecryptGroupCiphertext(env);
  }
}
