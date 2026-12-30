import {
  registrationCanceledError,
  throwIfRegistrationCanceled,
  wipeRegistrationKeyBundle,
} from "@/lib/crypto/registration-key-bundle";
import type { RegistrationKeyBundle } from "@/lib/crypto/types";
import {
  assemblePreparedDevice,
  DEFAULT_OTK_COUNT,
  generateDeviceSignalKeys,
  prepareDeviceSigningKey,
  type DeviceSigningKey,
  type PreparedDevice,
  type SignalKeyGenerator,
} from "@/lib/identity/account-setup";
import { DSK_ALIAS, type HardwareKeys } from "@/lib/identity/hardware-keys";

export type RegistrationSetupSession = {
  readonly signal: AbortSignal;
  cancel(): void;
  check(): void;
  /** Stop treating cancellation as a reason to abandon an account already sent to the server. */
  beginServer(): void;
  prepare(openLocal: () => Promise<void>): Promise<PreparedDevice>;
  discard(): Promise<void>;
  finish(): void;
};

export function createRegistrationSetupSession(opts: {
  engine: SignalKeyGenerator;
  hardwareKeys: HardwareKeys;
  signal?: AbortSignal;
  subscribeLock?: (cancel: () => void) => () => void;
  time: <T>(step: "prepare-device", fn: () => Promise<T>) => Promise<T>;
}): RegistrationSetupSession {
  const controller = new AbortController();
  let sentToServer = false;
  let keys: RegistrationKeyBundle | null = null;
  let signing: DeviceSigningKey | null = null;
  let device: PreparedDevice | null = null;
  let disposed = false;
  /** The first failure or external cancellation is the error reported to the caller. */
  let failure: { error: unknown } | undefined;

  const wipe = () => {
    wipeRegistrationKeyBundle(keys);
    if (device && device.identity !== keys?.identity) wipeRegistrationKeyBundle(device);
  };
  const cancel = () => {
    if (sentToServer || disposed) return;
    controller.abort();
    wipe();
  };
  const fail = (error: unknown) => {
    if (!controller.signal.aborted && !failure) failure = { error };
    cancel();
  };
  const cancelExternally = () => {
    if (!sentToServer && !disposed && !controller.signal.aborted) {
      failure = { error: registrationCanceledError() };
    }
    cancel();
  };
  if (opts.signal?.aborted) cancelExternally();
  else opts.signal?.addEventListener("abort", cancelExternally, { once: true });
  const unsubscribeLock = opts.subscribeLock?.(cancelExternally);

  const check = () => throwIfRegistrationCanceled(controller.signal);

  const discard = async () => {
    wipe();
    const own = signing;
    signing = null;
    keys = null;
    device = null;
    if (own) await opts.hardwareKeys.deleteKey(own.dskAlias).catch(() => undefined);
  };

  return {
    signal: controller.signal,
    cancel: cancelExternally,
    check,
    beginServer() {
      check();
      sentToServer = true;
    },
    discard,
    finish() {
      disposed = true;
      wipe();
      opts.signal?.removeEventListener("abort", cancelExternally);
      unsubscribeLock?.();
    },
    async prepare(openLocal) {
      return (async () => {
        check();
        const local = (async () => {
          await openLocal();
        })().catch((error: unknown) => {
          fail(error);
        });

        const generate = (async () => {
          try {
            keys = await generateDeviceSignalKeys(opts.engine, DEFAULT_OTK_COUNT, controller.signal);
            if (controller.signal.aborted) wipe();
          } catch (error) {
            fail(error);
          }
        })();

        const createSigning = (async () => {
          try {
            // Never replace an existing hardware key until the unlocked DB proves this phone has no account.
            signing = await prepareDeviceSigningKey(opts.hardwareKeys, DSK_ALIAS, {
              deferExisting: true,
              signal: controller.signal,
            });
          } catch (error) {
            fail(error);
          }
        })();

        const keyTiming = opts.time("prepare-device", async () => {
          await Promise.all([generate, createSigning]);
          if (failure) throw failure.error;
        });
        // Attach a handler immediately; the original error is reported below.
        void keyTiming.catch(() => undefined);

        try {
          // Wait for every branch: an internal abort must not hide the failure that caused it.
          await Promise.all([local, generate, createSigning, keyTiming.catch(() => undefined)]);
          if (failure) throw failure.error;
          check();
          if (!signing) {
            signing = await prepareDeviceSigningKey(opts.hardwareKeys, DSK_ALIAS, { signal: controller.signal });
          }
          check();
          if (!keys || !signing) throw new Error("Device key generation failed");
          device = assemblePreparedDevice(keys, signing);
          return device;
        } catch (error) {
          cancel();
          await Promise.all([local, generate, createSigning]);
          await discard();
          throw error;
        }
      })();
    },
  };
}
