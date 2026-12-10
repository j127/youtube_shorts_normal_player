import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import vm from "node:vm";

const read = (path) => readFileSync(join(import.meta.dir, "..", path), "utf8");

const SOURCE = read("src/popup.js");
const HTML = read("src/popup.html");
const MANIFESTS = ["firefox", "chrome"].map((name) =>
  JSON.parse(read(`manifests/${name}.json`))
);

// Let pending promise callbacks run.
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

function element() {
  const listeners = {};
  return {
    className: "",
    textContent: "",
    hidden: false,
    checked: false,
    disabled: false,
    listeners,
    addEventListener: (type, fn) => (listeners[type] = fn),
  };
}

// Run popup.js against fake popup elements and a fake extension API, the way
// the browser runs it when the toolbar button is clicked.
async function openPopup({
  contains = async () => true,
  request = async () => true,
  namespace = "browser",
  // What storage.local holds. The switch is on unless it says otherwise.
  stored = {},
  getStored = async (key) => (key in stored ? { [key]: stored[key] } : {}),
  // background.js's answer to the switch's message.
  sendMessage = async (message) => message.enabled,
  // The keyboard shortcut, or null for no commands API (Firefox for Android).
  shortcut = "Alt+Shift+S",
  os = "win",
}) {
  const elements = {
    status: element(),
    grant: element(),
    version: element(),
    enabled: element(),
    shortcut: element(),
  };
  // As in popup.html.
  elements.grant.hidden = true;
  elements.shortcut.hidden = true;
  elements.enabled.checked = true;
  elements.enabled.disabled = true;
  const calls = { contains: [], request: [], messages: [], storageReads: 0 };
  const storageListeners = [];
  const api = {
    permissions: {
      contains: (permissions) => {
        calls.contains.push(permissions);
        return contains();
      },
      request: (permissions) => {
        calls.request.push(permissions);
        return request();
      },
    },
    runtime: {
      getManifest: () => ({ version: "9.9.9" }),
      getPlatformInfo: async () => ({ os }),
      sendMessage: (message) => {
        calls.messages.push(message);
        return sendMessage(message);
      },
    },
    storage: {
      local: {
        get: (key) => {
          calls.storageReads++;
          return getStored(key);
        },
      },
      onChanged: { addListener: (fn) => storageListeners.push(fn) },
    },
  };
  if (shortcut !== null) {
    api.commands = {
      getAll: async () => [
        { name: "_execute_action", shortcut: "" },
        { name: "toggle-enabled", shortcut },
      ],
    };
  }

  const context = {
    document: { getElementById: (id) => elements[id] },
    [namespace]: api,
  };
  vm.createContext(context);
  vm.runInContext(SOURCE, context);
  await settle();

  return {
    ...elements,
    context,
    calls,
    click: () => elements.grant.listeners.click(),
    // The user flips the switch.
    flip: async (checked) => {
      elements.enabled.checked = checked;
      elements.enabled.listeners.change();
      await settle();
    },
    // storage.local changed, like when the keyboard shortcut is pressed.
    storageChange: (changes, area = "local") => {
      for (const fn of storageListeners) fn(changes, area);
    },
  };
}

describe("popup.js", () => {
  test("shows that it's active when YouTube access is granted", async () => {
    const popup = await openPopup({ contains: async () => true });
    expect(popup.status.className).toBe("ok");
    expect(popup.status.textContent).toContain("Active on YouTube");
    expect(popup.grant.hidden).toBe(true);
  });

  test("offers to grant access when it's missing", async () => {
    const popup = await openPopup({ contains: async () => false });
    expect(popup.status.className).toBe("warn");
    expect(popup.status.textContent).toContain("No access to YouTube");
    expect(popup.grant.hidden).toBe(false);
  });

  test("reports a failed check", async () => {
    const popup = await openPopup({
      contains: () => Promise.reject(new Error("nope")),
    });
    expect(popup.status.className).toBe("warn");
    expect(popup.status.textContent).toContain("Couldn't check");
    expect(popup.grant.hidden).toBe(true);
  });

  test("asks for exactly the manifests' host permissions", async () => {
    const popup = await openPopup({ contains: async () => false });
    popup.click();
    for (const manifest of MANIFESTS) {
      expect(popup.calls.contains[0].origins).toEqual(
        manifest.host_permissions
      );
      expect(popup.calls.request[0].origins).toEqual(manifest.host_permissions);
    }
  });

  test("requests access synchronously in the click handler", async () => {
    // Firefox rejects permissions.request() once the user-input handler returns.
    const popup = await openPopup({ contains: async () => false });
    popup.click();
    expect(popup.calls.request).toHaveLength(1);
  });

  test("shows access after the user grants it", async () => {
    const popup = await openPopup({
      contains: async () => false,
      request: async () => true,
    });
    popup.click();
    await settle();
    expect(popup.status.className).toBe("ok");
    expect(popup.grant.hidden).toBe(true);
  });

  test("keeps offering access if the user declines", async () => {
    const popup = await openPopup({
      contains: async () => false,
      request: async () => false,
    });
    popup.click();
    await settle();
    expect(popup.status.className).toBe("warn");
    expect(popup.grant.hidden).toBe(false);
  });

  test("checks again if the request fails", async () => {
    const popup = await openPopup({
      contains: async () => false,
      request: () => Promise.reject(new Error("closed")),
    });
    popup.click();
    await settle();
    expect(popup.calls.contains).toHaveLength(2);
    expect(popup.grant.hidden).toBe(false);
  });

  test("works with Chrome's namespace", async () => {
    const popup = await openPopup({
      contains: async () => true,
      namespace: "chrome",
    });
    expect(popup.status.className).toBe("ok");
  });

  test("shows the extension version", async () => {
    const popup = await openPopup({ contains: async () => true });
    expect(popup.version.textContent).toBe("Version 9.9.9");
  });
});

describe("the on/off switch", () => {
  test("is on when nothing is stored, and usable once read", async () => {
    const popup = await openPopup({});
    expect(popup.enabled.checked).toBe(true);
    expect(popup.enabled.disabled).toBe(false);
    expect(popup.status.className).toBe("ok");
  });

  test("shows that it's off", async () => {
    const popup = await openPopup({ stored: { enabled: false } });
    expect(popup.enabled.checked).toBe(false);
    expect(popup.status.className).toBe("off");
    expect(popup.status.textContent).toBe(
      "Off. Shorts open in the Shorts player."
    );
  });

  test("counts as on if storage can't be read", async () => {
    const popup = await openPopup({
      getStored: () => Promise.reject(new Error("nope")),
    });
    expect(popup.enabled.checked).toBe(true);
    expect(popup.enabled.disabled).toBe(false);
  });

  test("still says when there's no access to YouTube while it's off", async () => {
    const popup = await openPopup({
      contains: async () => false,
      stored: { enabled: false },
    });
    expect(popup.status.className).toBe("warn");
    expect(popup.grant.hidden).toBe(false);
  });

  test("asks background.js to turn it off and on", async () => {
    const popup = await openPopup({});
    await popup.flip(false);
    expect(popup.calls.messages).toEqual([
      { type: "setEnabled", enabled: false },
    ]);
    expect(popup.status.className).toBe("off");
    await popup.flip(true);
    expect(popup.calls.messages.at(-1)).toEqual({
      type: "setEnabled",
      enabled: true,
    });
    expect(popup.status.className).toBe("ok");
  });

  test("shows the new setting right away", async () => {
    let answer;
    const popup = await openPopup({
      sendMessage: () => new Promise((resolve) => (answer = resolve)),
    });
    popup.enabled.checked = false;
    popup.enabled.listeners.change();
    expect(popup.status.className).toBe("off");
    answer(false);
    await settle();
    expect(popup.enabled.checked).toBe(false);
  });

  test("shows what's stored if background.js couldn't change it", async () => {
    const popup = await openPopup({ sendMessage: async () => null });
    await popup.flip(false);
    expect(popup.calls.storageReads).toBe(2);
    expect(popup.enabled.checked).toBe(true);
    expect(popup.status.className).toBe("ok");
  });

  test("shows what's stored if the message fails", async () => {
    const popup = await openPopup({
      sendMessage: () => Promise.reject(new Error("no receiver")),
    });
    await popup.flip(false);
    expect(popup.enabled.checked).toBe(true);
  });

  test("follows the keyboard shortcut while the popup is open", async () => {
    const popup = await openPopup({});
    popup.storageChange({ enabled: { oldValue: true, newValue: false } });
    expect(popup.enabled.checked).toBe(false);
    expect(popup.status.className).toBe("off");
    popup.storageChange({ enabled: { oldValue: false, newValue: true } });
    expect(popup.enabled.checked).toBe(true);
  });

  test("ignores other storage changes", async () => {
    const popup = await openPopup({});
    popup.storageChange({ other: { newValue: false } });
    popup.storageChange({ enabled: { newValue: false } }, "sync");
    expect(popup.enabled.checked).toBe(true);
  });
});

describe("the keyboard shortcut", () => {
  test("is shown", async () => {
    const popup = await openPopup({});
    expect(popup.shortcut.hidden).toBe(false);
    expect(popup.shortcut.textContent).toBe("Shortcut: Alt+Shift+S");
  });

  test("is shown with a Mac's key names in Firefox", async () => {
    const popup = await openPopup({ shortcut: "MacCtrl+Shift+S", os: "mac" });
    expect(popup.shortcut.textContent).toBe("Shortcut: Control+Shift+S");
  });

  test("is shown with a Mac's key names in Chrome", async () => {
    const popup = await openPopup({ shortcut: "⌃⇧S", os: "mac" });
    expect(popup.shortcut.textContent).toBe("Shortcut: Control+Shift+S");
  });

  test("is hidden if the user removed it", async () => {
    const popup = await openPopup({ shortcut: "" });
    expect(popup.shortcut.hidden).toBe(true);
  });

  test("is hidden without the commands API (Firefox for Android)", async () => {
    const popup = await openPopup({ shortcut: null });
    expect(popup.shortcut.hidden).toBe(true);
    expect(popup.enabled.disabled).toBe(false);
  });
});

const { formatShortcut } = (await openPopup({})).context;

describe("formatShortcut", () => {
  test.each([
    ["Alt+Shift+S", false, "Alt+Shift+S"],
    ["Ctrl+Shift+Y", false, "Ctrl+Shift+Y"],
    ["MacCtrl+Shift+S", true, "Control+Shift+S"],
    ["Alt+Shift+S", true, "Option+Shift+S"],
    ["Ctrl+Shift+Y", true, "Command+Shift+Y"],
    ["Command+Shift+Y", true, "Command+Shift+Y"],
    ["⌃⇧S", true, "Control+Shift+S"],
    ["⇧⌘Y", true, "Shift+Command+Y"],
    ["⌥⇧F5", true, "Option+Shift+F5"],
  ])("%p (mac: %p) -> %p", (shortcut, mac, expected) => {
    expect(formatShortcut(shortcut, mac)).toBe(expected);
  });
});

describe("popup.html", () => {
  test("has the elements popup.js uses", () => {
    for (const id of ["status", "grant", "version", "enabled", "shortcut"]) {
      expect(HTML).toContain(`id="${id}"`);
    }
    expect(HTML).toMatch(/<button id="grant"[^>]*\bhidden\b/);
    expect(HTML).toMatch(/<p id="shortcut"[^>]*\bhidden\b/);
  });

  test("labels the switch, and keeps it off-limits until it's read", () => {
    const label = HTML.match(/<label class="switch">([\s\S]*?)<\/label>/);
    expect(label?.[1]).toContain("Open Shorts in the normal player");
    const input = label?.[1].match(/<input\b[^>]*>/)?.[0] ?? "";
    expect(input).toContain('id="enabled"');
    expect(input).toContain('type="checkbox"');
    expect(input).toContain('role="switch"');
    expect(input).toMatch(/\bchecked\b/);
    expect(input).toMatch(/\bdisabled\b/);
  });

  test("loads popup.js with no inline scripts (MV3 CSP forbids them)", () => {
    const scripts = [...HTML.matchAll(/<script\b([^>]*)>([^<]*)<\/script>/g)];
    expect(scripts.map(([, attrs]) => attrs.trim())).toEqual([
      'src="popup.js"',
    ]);
    expect(scripts.every(([, , body]) => body.trim() === "")).toBe(true);
  });

  test("links to the issue list, which works without a GitHub account", () => {
    // Most users don't have a GitHub account, and /issues/new/choose sends
    // signed-out visitors to the login page. The list is public.
    const link = HTML.match(
      /<a\b[^>]*\bhref="([^"]*)"[^>]*>\s*Report a problem\s*<\/a/
    );
    expect(link?.[1]).toBe(
      "https://github.com/j127/youtube_shorts_normal_player/issues"
    );
  });
});
