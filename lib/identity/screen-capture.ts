/**
 * Android FLAG_SECURE, wanted by several parties at once: secret screens (recovery code, forced),
 * the "Block screenshots" setting, and the app-switcher cover while the app is not in the
 * foreground. The flag is on when any of them wants it, so a recovery screen closing cannot
 * clear what the setting asked for (and the other way round). No-op where the native call is not
 * available (iOS: the switcher is covered by an in-app view instead).
 */
export type ScreenCaptureWants = { forced: boolean; setting: boolean; switcherCover: boolean };

export class ScreenCapture {
  private wants: ScreenCaptureWants = { forced: false, setting: false, switcherCover: false };
  private applied: boolean | null = null;

  constructor(private readonly native: (blocked: boolean) => Promise<unknown>) {}

  get blocked(): boolean {
    return this.wants.forced || this.wants.setting || this.wants.switcherCover;
  }

  set(partial: Partial<ScreenCaptureWants>): Promise<void> {
    this.wants = { ...this.wants, ...partial };
    return this.apply();
  }

  private async apply(): Promise<void> {
    const want = this.blocked;
    if (this.applied === want) return;
    this.applied = want;
    try {
      await this.native(want);
    } catch {
      this.applied = null; // best effort; try again next time
    }
  }
}
