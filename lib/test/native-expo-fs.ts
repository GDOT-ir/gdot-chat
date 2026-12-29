/** Disk-backed Expo SDK 58 fake: every byte operation completes asynchronously. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

type Operation = "read" | "write";
type Failure = { operation: Operation; error: Error; skip: number; uri?: string; synchronous: boolean };

export type FakeHandle = {
  uri: string;
  offset: number | null;
  closed: boolean;
  pending: number;
  readBytes(length: number): Promise<Uint8Array>;
  writeBytes(bytes: Uint8Array): Promise<void>;
  close(): void;
};

let root = "";
let handles: FakeHandle[] = [];
let violations: string[] = [];
let failures: Failure[] = [];
let operations: { operation: Operation; uri: string; offset: number; length: number }[] = [];

function delay(): Promise<void> {
  const timers = globalThis as unknown as { setImmediate?: (fn: () => void) => unknown };
  return new Promise((resolve) => {
    if (timers.setImmediate) timers.setImmediate(resolve);
    else setTimeout(resolve, 0);
  });
}

function local(uri: string): string {
  return fileURLToPath(uri);
}

function join(...parts: (string | { uri: string })[]): string {
  const values = parts.map((p) => (typeof p === "string" ? p : p.uri));
  const first = values.shift();
  if (!first) throw new Error("A filesystem path is required");
  const base = first.startsWith("file://") ? local(first) : first;
  return pathToFileURL(path.join(base, ...values)).href;
}

export function resetDisk(): void {
  cleanupDisk();
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "gdot-native-fs-")));
  for (const name of ["documents", "cache", "input"]) fs.mkdirSync(path.join(root, name));
  handles = [];
  violations = [];
  failures = [];
  operations = [];
}

export function cleanupDisk(): void {
  if (root) fs.rmSync(root, { recursive: true, force: true });
  root = "";
}

export function diskPath(uri: string): string {
  return local(uri);
}

export function diskBytes(uri: string): Uint8Array {
  return new Uint8Array(fs.readFileSync(local(uri)));
}

export function seedFile(name: string, bytes: Uint8Array): string {
  const file = path.join(root, "input", name);
  fs.writeFileSync(file, bytes);
  return pathToFileURL(file).href;
}

export function injectFailure(
  operation: Operation,
  message: string,
  opts: { skip?: number; uri?: string; synchronous?: boolean } = {},
): Error {
  const error = new Error(message);
  failures.push({ operation, error, skip: opts.skip ?? 0, uri: opts.uri, synchronous: !!opts.synchronous });
  return error;
}

export function diskState() {
  return {
    handles,
    violations,
    operations,
    pendingFailures: failures.length,
    openHandles: handles.filter((h) => !h.closed),
  };
}

function remove(uri: string): void {
  if (!fs.existsSync(local(uri))) throw new Error("Cannot delete a missing filesystem entry");
  if (handles.some((h) => !h.closed && (h.uri === uri || h.uri.startsWith(uri + "/")))) {
    const message = "Deleted a filesystem entry while a handle was open";
    violations.push(message);
    throw new Error(message);
  }
  fs.rmSync(local(uri), { recursive: true });
}

export class Directory {
  uri: string;
  constructor(...parts: (string | { uri: string })[]) {
    this.uri = join(...parts);
  }
  get exists(): boolean {
    return fs.existsSync(local(this.uri)) && fs.statSync(local(this.uri)).isDirectory();
  }
  get name(): string {
    return path.basename(local(this.uri));
  }
  create(): void {
    fs.mkdirSync(local(this.uri));
  }
  delete(): void {
    remove(this.uri);
  }
  list(): (Directory | File)[] {
    return fs.readdirSync(local(this.uri), { withFileTypes: true }).map((entry) =>
      entry.isDirectory() ? new Directory(this, entry.name) : new File(this, entry.name),
    );
  }
}

export const Paths = {
  get cache(): Directory {
    return new Directory(pathToFileURL(path.join(root, "cache")).href);
  },
  get document(): Directory {
    return new Directory(pathToFileURL(path.join(root, "documents")).href);
  },
};

export class File {
  uri: string;
  constructor(...parts: (string | { uri: string })[]) {
    this.uri = join(...parts);
  }
  get exists(): boolean {
    return fs.existsSync(local(this.uri)) && fs.statSync(local(this.uri)).isFile();
  }
  get size(): number {
    return this.exists ? fs.statSync(local(this.uri)).size : 0;
  }
  get name(): string {
    return path.basename(local(this.uri));
  }
  create(): void {
    fs.writeFileSync(local(this.uri), new Uint8Array(), { flag: "wx" });
  }
  delete(): void {
    remove(this.uri);
  }
  async move(destination: File): Promise<void> {
    await delay();
    fs.renameSync(local(this.uri), local(destination.uri));
    this.uri = destination.uri;
  }
  open(): FakeHandle {
    if (!this.exists) throw new Error("Cannot open a missing file");
    const uri = this.uri;

    function execute<T>(operation: Operation, length: number, work: (offset: number) => T): Promise<T> {
      const failIndex = failures.findIndex((f) => {
        if (f.operation !== operation || (f.uri !== undefined && f.uri !== uri)) return false;
        if (f.skip > 0) {
          f.skip--;
          return false;
        }
        return true;
      });
      const failure = failIndex >= 0 ? failures.splice(failIndex, 1)[0] : undefined;
      if (failure?.synchronous) throw failure.error;
      handle.pending++;
      return (async () => {
        try {
          await delay();
          if (handle.closed) {
            const message = `Closed file handle before ${operation} completed`;
            violations.push(message);
            throw new Error(message);
          }
          if (failure) throw failure.error;
          const offset = handle.offset!;
          const result = work(offset);
          operations.push({ operation, uri, offset, length });
          return result;
        } finally {
          handle.pending--;
        }
      })();
    }

    const handle: FakeHandle = {
      uri,
      offset: 0,
      closed: false,
      pending: 0,
      readBytes(length: number) {
        return execute("read", length, (offset) => {
          const all = fs.readFileSync(local(uri));
          const result = new Uint8Array(all.subarray(offset, offset + length));
          handle.offset = offset + result.length;
          return result;
        });
      },
      writeBytes(bytes: Uint8Array) {
        return execute("write", bytes.length, (offset) => {
          const fd = fs.openSync(local(uri), "r+");
          try {
            fs.writeSync(fd, bytes, 0, bytes.length, offset);
          } finally {
            fs.closeSync(fd);
          }
          handle.offset = offset + bytes.length;
        });
      },
      close() {
        if (this.closed) throw new Error("File handle closed twice");
        if (this.pending > 0) violations.push("File handle closed with pending byte operations");
        this.closed = true;
        this.offset = null;
      },
    };
    handles.push(handle);
    return handle;
  }
}
