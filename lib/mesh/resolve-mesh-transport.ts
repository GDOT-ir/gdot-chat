import { getGdotMeshNativeModule } from "../../modules/gdot-mesh/src";
import { NativeMeshTransport, UnsupportedMeshTransport } from "./native-mesh-transport";
import type { MeshTransport } from "./mesh-types";

let cachedTransport: MeshTransport | null = null;
let testOverride: MeshTransport | null = null;

export function getMeshTransport(): MeshTransport {
  if (testOverride) return testOverride;
  if (cachedTransport) return cachedTransport;
  const nativeMod = getGdotMeshNativeModule();
  if (nativeMod) {
    cachedTransport = new NativeMeshTransport(nativeMod);
  } else {
    cachedTransport = new UnsupportedMeshTransport();
  }
  return cachedTransport;
}

export function setMeshTransportForTests(transport: MeshTransport | null): void {
  testOverride = transport;
  if (!transport) cachedTransport = null;
}
