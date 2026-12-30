/**
 * Detox E2E: Settings -> Language picker (System / English / فارسی) and RTL restart notice.
 */
const { expectVisible, tapById } = require("./helpers/actions.cjs");
const { launchFreshAndRegister } = require("./helpers/auth.cjs");

describe("26 — Language picker", () => {
  beforeAll(async () => {
    await launchFreshAndRegister("e2e_lang");
  });

  it("opens Language from Settings, switches to Persian, shows restart notice, and switches back to English", async () => {
    await tapById("tab-settings");
    await tapById("settings-row-language");
    await expectVisible("language-screen");
    await expectVisible("language-option-system");
    await expectVisible("language-option-en");
    await expectVisible("language-option-fa");

    await tapById("language-option-fa");
    await expectVisible("language-restart-notice");

    await tapById("language-option-en");
    await expectVisible("language-option-en");
  });
});
