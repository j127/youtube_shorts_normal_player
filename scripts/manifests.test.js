import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const read = (name) =>
  JSON.parse(readFileSync(join(ROOT, "manifests", `${name}.json`), "utf8"));

const FIREFOX = read("firefox");
const CHROME = read("chrome");

// Everything except browser_specific_settings and background must match between
// browsers.
const SHARED_KEYS = [
  "manifest_version",
  "name",
  "version",
  "description",
  "icons",
  "action",
  "commands",
  "permissions",
  "host_permissions",
  "declarative_net_request",
  "content_scripts",
];

describe("manifests", () => {
  test("have the same top-level keys apart from Firefox's settings", () => {
    const { browser_specific_settings, ...firefoxRest } = FIREFOX;
    expect(Object.keys(firefoxRest).sort()).toEqual(Object.keys(CHROME).sort());
    expect(browser_specific_settings).toBeDefined();
  });

  test.each(SHARED_KEYS)("share %p", (key) => {
    expect(FIREFOX[key]).toBeDefined();
    expect(FIREFOX[key]).toEqual(CHROME[key]);
  });

  test("reference only files that exist in src/", () => {
    const files = [
      ...Object.values(CHROME.icons),
      CHROME.action.default_popup,
      ...CHROME.declarative_net_request.rule_resources.map((r) => r.path),
      ...CHROME.content_scripts.flatMap((c) => c.js),
      CHROME.background.service_worker,
      ...FIREFOX.background.scripts,
    ];
    for (const file of files) {
      expect(existsSync(join(ROOT, "src", file))).toBe(true);
    }
  });

  test("load the same background script the way each browser needs", () => {
    // Firefox runs MV3 background scripts as an event page; Chrome needs a
    // service worker.
    expect(FIREFOX.background).toEqual({ scripts: ["background.js"] });
    expect(CHROME.background).toEqual({ service_worker: "background.js" });
  });

  test("ask for storage, for the on/off switch", () => {
    expect(CHROME.permissions).toContain("storage");
  });

  test("give the on/off switch a shortcut without Alt on a Mac", () => {
    // Macs have no Alt key. In both browsers MacCtrl is the Control key.
    const { suggested_key, description } = CHROME.commands["toggle-enabled"];
    expect(suggested_key).toEqual({
      default: "Alt+Shift+S",
      mac: "MacCtrl+Shift+S",
    });
    expect(description).toBeString();
  });

  test("Firefox declares desktop and Android support", () => {
    const { gecko, gecko_android } = FIREFOX.browser_specific_settings;
    expect(gecko.id).toBeString();
    expect(gecko.strict_min_version).toBeString();
    // data_collection_permissions needs Firefox for Android 142.
    expect(gecko_android.strict_min_version).toBe("142.0");
  });
});
