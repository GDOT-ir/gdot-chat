/**
 * In-memory stand-in for expo-file-system (Directory / File / Paths) in Node (Vitest).
 * The real package cannot be imported outside React Native.
 */
type Node = { kind: "file"; content: string } | { kind: "dir" };

const nodes = new Map<string, Node>();

function uriOf(part: unknown): string {
  if (typeof part === "string") return part;
  if (part && typeof part === "object" && typeof (part as { uri?: unknown }).uri === "string") {
    return (part as { uri: string }).uri;
  }
  return String(part);
}

function join(...parts: unknown[]): string {
  return parts
    .map(uriOf)
    .map((p, i) => (i === 0 ? p.replace(/\/+$/, "") : p.replace(/^\/+|\/+$/g, "")))
    .filter((p) => p.length > 0)
    .join("/");
}

function parentOf(uri: string): string {
  const i = uri.lastIndexOf("/");
  return i > 0 ? uri.slice(0, i) : "";
}

export const Paths = {
  cache: { uri: "file:///cache" },
  document: { uri: "file:///document" },
};

export class Directory {
  readonly uri: string;
  constructor(...parts: unknown[]) {
    this.uri = join(...parts);
  }
  get exists(): boolean {
    return nodes.get(this.uri)?.kind === "dir";
  }
  get name(): string {
    return this.uri.split("/").pop() ?? "";
  }
  create(): void {
    nodes.set(this.uri, { kind: "dir" });
  }
  delete(): void {
    if (!this.exists) throw new Error("directory does not exist: " + this.uri);
    for (const key of [...nodes.keys()]) {
      if (key === this.uri || key.startsWith(this.uri + "/")) nodes.delete(key);
    }
  }
  list(): (Directory | File)[] {
    if (!this.exists) throw new Error("directory does not exist: " + this.uri);
    const out: (Directory | File)[] = [];
    for (const [key, node] of nodes) {
      if (parentOf(key) !== this.uri) continue;
      out.push(node.kind === "dir" ? new Directory(key) : new File(key));
    }
    return out;
  }
}

export class File {
  readonly uri: string;
  constructor(...parts: unknown[]) {
    this.uri = join(...parts);
  }
  get exists(): boolean {
    return nodes.get(this.uri)?.kind === "file";
  }
  get name(): string {
    return this.uri.split("/").pop() ?? "";
  }
  create(): void {
    nodes.set(this.uri, { kind: "file", content: "" });
  }
  write(contents: string): void {
    if (!this.exists) throw new Error("file does not exist: " + this.uri);
    nodes.set(this.uri, { kind: "file", content: String(contents) });
  }
  async text(): Promise<string> {
    const n = nodes.get(this.uri);
    if (!n || n.kind !== "file") throw new Error("file does not exist: " + this.uri);
    return n.content;
  }
  delete(): void {
    if (!this.exists) throw new Error("file does not exist: " + this.uri);
    nodes.delete(this.uri);
  }
}

/** Test helper: reset the in-memory filesystem. */
export function __resetFileSystemStub(): void {
  nodes.clear();
}

/** Test helper: every path currently present. */
export function __fileSystemStubPaths(): string[] {
  return [...nodes.keys()].sort();
}
