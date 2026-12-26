import path from "node:path";
import { describe, expect, it } from "vitest";
import { scanNativeNetworkSource, scanRepoNativeNetwork } from "./native-network-guards";

const repoRoot = path.resolve(__dirname, "..", "..");

describe("native network code guards (SEC-59 / SEC-63)", () => {
  it("synthetic positive fixtures accept bounded executors, runOnUiThread, and capped registries", () => {
    const safeKt = `
      class GoodTransport {
        // Executors.newCachedThreadPool()
        private val exec = Executors.newFixedThreadPool(4)
        fun ui(activity: Activity) { activity.runOnUiThread { } }
      }
    `;
    expect(scanNativeNetworkSource("modules/x/android/GoodTransport.kt", safeKt)).toEqual([]);

    const safeReg = `
      class GoodPeerRegistry {
        companion object { const val MAX_PEERS = 64 }
        private val peers = ConcurrentHashMap<String, String>()
        fun upsert(id: String, v: String) {
          if (peers.size >= MAX_PEERS && !peers.containsKey(id)) return
          peers[id] = v
        }
      }
    `;
    expect(scanNativeNetworkSource("modules/x/android/GoodPeerRegistry.kt", safeReg)).toEqual([]);

    const safeSwift = `
      final class GoodBleTransport {
        private let queue = DispatchQueue(label: "ble.serial")
      }
    `;
    expect(scanNativeNetworkSource("modules/x/ios/GoodBleTransport.swift", safeSwift)).toEqual([]);
  });

  it("synthetic negative fixtures catch cached/variable thread pools, raw threads, Swift concurrentPerform, and uncapped registries", () => {
    const badKt = `
      class BadTransport {
        private val a = Executors.newCachedThreadPool()
        private val b = Executors.newFixedThreadPool(maxThreads)
        private val c = Executors.newFixedThreadPool(64)
        fun go() { Thread { }.start() }
      }
    `;
    const ktKinds = scanNativeNetworkSource("modules/x/android/BadTransport.kt", badKt).map((v) => v.kind);
    expect(ktKinds).toEqual([
      "unbounded-cached-thread-pool",
      "unbounded-fixed-thread-pool",
      "unbounded-fixed-thread-pool",
      "raw-thread-spawn",
    ]);

    const badReg = `
      class BadPeerRegistry {
        private val peers = ConcurrentHashMap<String, String>()
        fun upsert(id: String, v: String) { peers[id] = v }
      }
    `;
    expect(scanNativeNetworkSource("modules/x/android/BadPeerRegistry.kt", badReg).map((v) => v.kind))
      .toEqual(["uncapped-registry"]);

    const badSwift = `
      final class BadMeshTransport {
        func run() {
          DispatchQueue.concurrentPerform(iterations: 100) { _ in }
          let t = Thread()
        }
      }
    `;
    expect(scanNativeNetworkSource("modules/x/ios/BadMeshTransport.swift", badSwift).map((v) => v.kind))
      .toEqual(["swift-concurrent-perform", "swift-raw-thread"]);
  });

  it("repo native modules have no unbounded executors, raw transport threads, or uncapped registries (catches SEC-59/SEC-63/SEC-61)", () => {
    const violations = scanRepoNativeNetwork(repoRoot);
    const formatted = violations.map(
      (v) => `  [${v.findingId ?? v.kind}] ${v.file}:${v.line} (${v.kind}) — ${v.snippet}\n    Fix: ${v.fixHint}`,
    );
    expect(
      violations,
      "Native network guard violations detected:\n" + formatted.join("\n"),
    ).toEqual([]);
  });
});

