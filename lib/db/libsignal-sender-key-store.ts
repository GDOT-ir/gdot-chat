import type { SignalAddress } from "@/lib/crypto/signal-crypto-provider";
import type { IDatabase } from "./database-types";

export interface ILibSignalSenderKeyStore {
  loadSenderKey(sender: SignalAddress, distributionId: string): Promise<Uint8Array | null>;
  saveSenderKey(sender: SignalAddress, distributionId: string, record: Uint8Array): Promise<void>;
  getGroupDistributionId(groupId: string): Promise<string | null>;
  setGroupDistributionId(groupId: string, distributionId: string): Promise<void>;
  deleteGroupDistributionId(groupId: string): Promise<void>;
  deleteAll(): Promise<void>;
  listSenderKeys?(): Promise<{ sender: SignalAddress; distributionId: string; record: Uint8Array }[]>;
}

export class LibSignalSenderKeyStore implements ILibSignalSenderKeyStore {
  constructor(private readonly db: IDatabase) {}

  async loadSenderKey(sender: SignalAddress, distributionId: string): Promise<Uint8Array | null> {
    const row = await this.db.getFirst<{ record: Uint8Array }>(
      `SELECT record FROM libsignal_sender_keys
       WHERE sender_name = ? AND sender_device_id = ? AND distribution_id = ?`,
      [sender.name, sender.deviceId, distributionId],
    );
    return row?.record ?? null;
  }

  async saveSenderKey(sender: SignalAddress, distributionId: string, record: Uint8Array): Promise<void> {
    await this.db.run(
      `INSERT OR REPLACE INTO libsignal_sender_keys
       (sender_name, sender_device_id, distribution_id, record, updated_at)
       VALUES (?, ?, ?, ?, ?)`,
      [sender.name, sender.deviceId, distributionId, record, Date.now()],
    );
  }

  async getGroupDistributionId(groupId: string): Promise<string | null> {
    const row = await this.db.getFirst<{ distribution_id: string }>(
      `SELECT distribution_id FROM libsignal_group_distributions WHERE group_id = ?`,
      [groupId],
    );
    return row?.distribution_id ?? null;
  }

  async setGroupDistributionId(groupId: string, distributionId: string): Promise<void> {
    await this.db.run(
      `INSERT OR REPLACE INTO libsignal_group_distributions (group_id, distribution_id, updated_at)
       VALUES (?, ?, ?)`,
      [groupId, distributionId, Date.now()],
    );
  }

  async deleteGroupDistributionId(groupId: string): Promise<void> {
    await this.db.run(
      `DELETE FROM libsignal_group_distributions WHERE group_id = ?`,
      [groupId],
    );
  }

  async deleteAll(): Promise<void> {
    await this.db.withTransaction(async () => {
      await this.db.run(`DELETE FROM libsignal_sender_keys`);
      await this.db.run(`DELETE FROM libsignal_group_distributions`);
    });
  }

  async listSenderKeys(): Promise<{ sender: SignalAddress; distributionId: string; record: Uint8Array }[]> {
    const rows = await this.db.getAll<{
      sender_name: string;
      sender_device_id: number;
      distribution_id: string;
      record: Uint8Array;
    }>(
      "SELECT sender_name, sender_device_id, distribution_id, record FROM libsignal_sender_keys",
    );
    return rows.map((r) => ({
      sender: { name: r.sender_name, deviceId: r.sender_device_id },
      distributionId: r.distribution_id,
      record: r.record,
    }));
  }
}

export class InMemoryLibSignalSenderKeyStore implements ILibSignalSenderKeyStore {
  private readonly records = new Map<string, Uint8Array>();
  private readonly distributions = new Map<string, string>();

  private key(sender: SignalAddress, distributionId: string): string {
    return sender.name + ':' + String(sender.deviceId) + '|' + distributionId;
  }

  async loadSenderKey(sender: SignalAddress, distributionId: string): Promise<Uint8Array | null> {
    const rec = this.records.get(this.key(sender, distributionId));
    return rec ? new Uint8Array(rec) : null;
  }

  async saveSenderKey(sender: SignalAddress, distributionId: string, record: Uint8Array): Promise<void> {
    this.records.set(this.key(sender, distributionId), new Uint8Array(record));
  }

  async listSenderKeys(): Promise<{ sender: SignalAddress; distributionId: string; record: Uint8Array }[]> {
    const out: { sender: SignalAddress; distributionId: string; record: Uint8Array }[] = [];
    for (const [k, rec] of this.records.entries()) {
      const pipe = k.lastIndexOf('|');
      const distributionId = k.slice(pipe + 1);
      const addrPart = k.slice(0, pipe);
      const colon = addrPart.lastIndexOf(':');
      out.push({
        sender: { name: addrPart.slice(0, colon), deviceId: Number(addrPart.slice(colon + 1)) },
        distributionId,
        record: new Uint8Array(rec),
      });
    }
    return out;
  }

  async getGroupDistributionId(groupId: string): Promise<string | null> {
    return this.distributions.get(groupId) ?? null;
  }

  async setGroupDistributionId(groupId: string, distributionId: string): Promise<void> {
    this.distributions.set(groupId, distributionId);
  }

  async deleteGroupDistributionId(groupId: string): Promise<void> {
    this.distributions.delete(groupId);
  }

  async listAllRaw(): Promise<{ sender: SignalAddress; distributionId: string; record: Uint8Array }[]> {
    const out: { sender: SignalAddress; distributionId: string; record: Uint8Array }[] = [];
    for (const [k, v] of this.records.entries()) {
      const [addrPart, distributionId] = k.split('|');
      const lastColon = addrPart!.lastIndexOf(':');
      const name = addrPart!.slice(0, lastColon);
      const deviceId = Number(addrPart!.slice(lastColon + 1));
      out.push({ sender: { name, deviceId }, distributionId: distributionId!, record: new Uint8Array(v) });
    }
    return out;
  }

  async deleteAll(): Promise<void> {
    this.records.clear();
    this.distributions.clear();
  }
}
