/**
 * Phase 3 round 1b follow-up — keep the screen on while a chat-history transfer runs.
 *
 * The progress screen calls set(true) only while the transfer is actually running (waiting /
 * sending / receiving / finishing) AND the screen is focused; it calls set(false) as soon as the
 * transfer ends, fails, pauses or is cancelled, or the screen loses focus or unmounts. Calls are
 * applied in order, so a quick on→off never leaves the screen awake. Keeping the screen on does
 * not change locking: the power button, device lock and the app lock still lock the app, which
 * closes the database and replaces this screen (so keep-awake is released).
 */

import type { HistoryPhase } from "./history-transfer-service";

export const HISTORY_KEEP_AWAKE_TAG = "gdot-history-transfer";

export type KeepAwakeApi = {
  activateKeepAwakeAsync(tag: string): Promise<void>;
  deactivateKeepAwake(tag: string): Promise<void>;
};

/** Phases in which a transfer is actively running. */
export const HISTORY_RUNNING_PHASES: readonly HistoryPhase[] = ["waiting", "sending", "receiving", "finishing"];

export function isTransferRunning(phase: HistoryPhase): boolean {
  return HISTORY_RUNNING_PHASES.includes(phase);
}

export function shouldKeepAwake(phase: HistoryPhase, focused: boolean): boolean {
  return focused && isTransferRunning(phase);
}

export class HistoryKeepAwake {
  private want = false;
  private applied = false;
  private chain: Promise<void> = Promise.resolve();

  constructor(
    private readonly api: KeepAwakeApi,
    private readonly tag: string = HISTORY_KEEP_AWAKE_TAG,
  ) {}

  get active(): boolean {
    return this.applied;
  }

  /** Ask for the screen to stay awake (true) or allow it to sleep again (false). Never throws. */
  set(on: boolean): Promise<void> {
    this.want = on;
    this.chain = this.chain.then(() => this.apply());
    return this.chain;
  }

  private async apply(): Promise<void> {
    // A call can be overtaken while it waits in the queue: only the latest wish matters.
    const want = this.want;
    if (want === this.applied) return;
    try {
      if (want) await this.api.activateKeepAwakeAsync(this.tag);
      else await this.api.deactivateKeepAwake(this.tag);
      this.applied = want;
    } catch {
      // Not supported here (e.g. a browser without wake lock): the transfer still works.
    }
  }
}
