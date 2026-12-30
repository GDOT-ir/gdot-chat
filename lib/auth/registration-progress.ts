import { devLog } from "@/lib/ui/logger";
import { t } from "@/lib/i18n";
/** User-visible stages of account setup on this phone. */
export type RegistrationStage = "securing-pin" | "creating-keys" | "registering-account";

export type RegistrationStageListener = (stage: RegistrationStage) => void;

export const REGISTRATION_STAGE_LABELS: Record<RegistrationStage, string> = {
  "securing-pin": t("setPin.stageSecuring"),
  "creating-keys": t("setPin.stageKeys"),
  "registering-account": t("setPin.stageRegistering"),
};

/** Fixed step names only: timing logs can never carry a PIN, key, username or error text. */
export type RegistrationStep =
  | "create-kek"
  | "open-db"
  | "prepare-device"
  | "create-account"
  | "server-call"
  | "persist-account"
  | "login"
  | "refresh-auth"
  | "unlock"
  | "check-biometrics"
  | "navigate"
  | "total";

export type RegistrationProgress = {
  stage(stage: RegistrationStage): void;
  time<T>(step: RegistrationStep, fn: () => Promise<T>): Promise<T>;
  finish(outcome?: "ok" | "failed"): void;
};

function timingLoggingEnabled(): boolean {
  if (typeof __DEV__ !== "undefined" && __DEV__) return true;
  // Static access so Expo inlines this build-time flag into release bundles.
  return process.env.EXPO_PUBLIC_SIGNUP_TIMING === "1";
}

export function createRegistrationProgress(
  onStage?: RegistrationStageListener,
  logTimings: boolean = timingLoggingEnabled(),
): RegistrationProgress {
  let current: RegistrationStage | null = null;
  const totalStarted = logTimings ? Date.now() : 0;
  let finished = false;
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
        devLog(`[signup-timing] ${step} ${outcome} ${Date.now() - started}ms`);
      }
    },
    finish(outcome = "ok") {
      if (!logTimings || finished) return;
      finished = true;
      devLog(`[signup-timing] total ${outcome} ${Date.now() - totalStarted}ms`);
    },
  };
}
