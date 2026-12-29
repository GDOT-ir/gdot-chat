/** User-visible stages of account setup on this phone. */
export type RegistrationStage = "securing-pin" | "creating-keys" | "registering-account";

export type RegistrationStageListener = (stage: RegistrationStage) => void;

export const REGISTRATION_STAGE_LABELS: Record<RegistrationStage, string> = {
  "securing-pin": "Securing your PIN…",
  "creating-keys": "Creating your keys…",
  "registering-account": "Registering account…",
};

/** Fixed step names only: timing logs can never carry a PIN, key, username or error text. */
export type RegistrationStep =
  | "create-kek"
  | "open-db"
  | "prepare-device"
  | "create-account"
  | "server-call"
  | "persist-account"
  | "login";

export type RegistrationProgress = {
  stage(stage: RegistrationStage): void;
  time<T>(step: RegistrationStep, fn: () => Promise<T>): Promise<T>;
};

function devLogging(): boolean {
  return typeof __DEV__ !== "undefined" && __DEV__;
}

export function createRegistrationProgress(
  onStage?: RegistrationStageListener,
  logTimings: boolean = devLogging(),
): RegistrationProgress {
  let current: RegistrationStage | null = null;
  return {
    stage(stage) {
      if (stage === current) return;
      current = stage;
      try {
        onStage?.(stage);
      } catch {
        // A progress listener must never abort account setup.
      }
    },
    async time(step, fn) {
      if (!logTimings) return fn();
      const started = Date.now();
      let outcome = "failed";
      try {
        const result = await fn();
        outcome = "ok";
        return result;
      } finally {
        console.log(`[signup-timing] ${step} ${outcome} ${Date.now() - started}ms`);
      }
    },
  };
}
