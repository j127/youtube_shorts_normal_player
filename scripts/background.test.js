import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import vm from "node:vm";

// src/background.js is a classic script (Firefox loads it as an event page,
// Chrome as a service worker), so run it in its own global scope.
const SOURCE = readFileSync(
  join(import.meta.dir, "../src/background.js"),
  "utf8"
);

// The sender of a message from popup.html.
const POPUP_SENDER = { url: "chrome-extension://abcdefgh/popup.html" };

// Let pending promise callbacks run.
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

// Load background.js with a stubbed extension API. Records the webRequest
// listener, every updateSessionRules() call, and what the on/off switch changes.
function loadBackground({
  namespace = "browser",
  failUpdates = false,
  // What storage.local holds. The switch is on unless it says otherwise.
  stored = {},
  failStorage = false,
  failRulesets = false,
  // The session rules that are already there.
  sessionRules = [],
  // False for no commands API (Firefox for Android).
  commands = true,
} = {}) {
  const updates = [];
  const rulesets = [];
  const badges = [];
  const warnings = [];
  const listeners = {};
  let listener = null;
  let filter = null;
  let extraInfoSpec = null;
  const event = (name) => ({ addListener: (fn) => (listeners[name] = fn) });

  const api = {
    declarativeNetRequest: {
      updateSessionRules: async (options) => {
        updates.push(options);
        if (failUpdates) throw new Error("rule limit reached");
      },
      getSessionRules: async () => sessionRules,
      updateEnabledRulesets: async (options) => {
        rulesets.push(options);
        if (failRulesets) throw new Error("no such ruleset");
      },
    },
    webRequest: {
      onHeadersReceived: {
        addListener: (fn, urlFilter, extra) => {
          listener = fn;
          filter = urlFilter;
          extraInfoSpec = extra;
        },
      },
    },
    storage: {
      local: {
        get: async (key) => {
          if (failStorage) throw new Error("storage is broken");
          return key in stored ? { [key]: stored[key] } : {};
        },
        set: async (items) => Object.assign(stored, items),
      },
    },
    action: {
      setBadgeText: async ({ text }) => badges.push({ text }),
      setBadgeBackgroundColor: async ({ color }) => badges.push({ color }),
    },
    runtime: {
      getURL: (path) => `chrome-extension://abcdefgh/${path}`,
      onStartup: event("startup"),
      onInstalled: event("installed"),
      onMessage: event("message"),
    },
  };
  if (commands) api.commands = { onCommand: event("command") };

  const context = {
    URL,
    console: { warn: (...args) => warnings.push(args) },
    [namespace]: api,
  };
  vm.createContext(context);
  vm.runInContext(SOURCE, context);

  return {
    context,
    stored,
    updates,
    rulesets,
    badges,
    warnings,
    listeners,
    filter,
    extraInfoSpec,
    // Send a message from the popup (or from a content script), and wait for
    // the answer.
    message: async (message, sender = POPUP_SENDER) => {
      let response;
      const async = listeners.message(message, sender, (r) => (response = r));
      await settle();
      return { async, response };
    },
    // Press the keyboard shortcut.
    command: async (name) => {
      listeners.command(name);
      await settle();
    },
    // Fire onHeadersReceived and wait for any rule update it starts.
    respond: async (details) => {
      listener({ type: "main_frame", ...details });
      await new Promise((resolve) => setTimeout(resolve, 0));
    },
    // A redirect response from url to location (absolute or relative).
    redirect: async (url, location, statusCode = 303) => {
      listener({
        url,
        statusCode,
        responseHeaders: [{ name: "location", value: location }],
        type: "main_frame",
      });
      await new Promise((resolve) => setTimeout(resolve, 0));
    },
  };
}

// The details of an onHeadersReceived event for a /watch request.
function response(statusCode, responseHeaders) {
  return {
    url: "https://www.youtube.com/watch?v=abc123",
    statusCode,
    responseHeaders,
  };
}

describe("getBouncedVideoId", () => {
  const { context } = loadBackground();

  test.each([
    [
      "https://www.youtube.com/watch?v=abc123",
      "https://www.youtube.com/shorts/abc123",
      "abc123",
    ],
    [
      "https://m.youtube.com/watch?v=abc-_123&si=x",
      "https://m.youtube.com/shorts/abc-_123?si=x",
      "abc-_123",
    ],
    [
      "https://youtube.com/watch?v=abc123",
      "https://www.youtube.com/shorts/abc123/",
      "abc123",
    ],
  ])("%p -> %p is a bounce of %p", (from, to, expected) => {
    expect(context.getBouncedVideoId(from, to)).toBe(expected);
  });

  test.each([
    // Our own redirect, the other way.
    [
      "https://www.youtube.com/shorts/abc123",
      "https://www.youtube.com/watch?v=abc123",
    ],
    // Not from a watch page.
    ["https://www.youtube.com/", "https://www.youtube.com/shorts/abc123"],
    [
      "https://www.youtube.com/watch/abc123",
      "https://www.youtube.com/shorts/abc123",
    ],
    // Not to a Short.
    [
      "https://www.youtube.com/watch?v=abc123",
      "https://www.youtube.com/watch?v=abc123&pp=x",
    ],
    [
      "https://www.youtube.com/watch?v=abc123",
      "https://www.youtube.com/shorts/",
    ],
    [
      "https://www.youtube.com/watch?v=abc123",
      "https://www.youtube.com/@chan/shorts",
    ],
    // Not YouTube.
    [
      "https://www.youtube.com/watch?v=abc123",
      "https://example.com/shorts/abc123",
    ],
    [
      "https://www.youtube.com.example.com/watch?v=abc123",
      "https://www.youtube.com/shorts/abc123",
    ],
    // An ID that would be unsafe in a filter.
    [
      "https://www.youtube.com/watch?v=abc123",
      "https://www.youtube.com/shorts/abc*123",
    ],
    ["not a url", "https://www.youtube.com/shorts/abc123"],
    ["https://www.youtube.com/watch?v=abc123", undefined],
  ])("ignores %p -> %p", (from, to) => {
    expect(context.getBouncedVideoId(from, to)).toBeNull();
  });
});

describe("getRedirectUrl", () => {
  const { context } = loadBackground();
  const location = (value) => [{ name: "Location", value }];

  test.each([301, 302, 303, 307, 308])("reads a %p redirect", (status) => {
    expect(
      context.getRedirectUrl(
        response(status, location("https://www.youtube.com/shorts/abc123"))
      )
    ).toBe("https://www.youtube.com/shorts/abc123");
  });

  test("keeps YouTube's http:// Location as sent", () => {
    expect(
      context.getRedirectUrl(
        response(303, location("http://www.youtube.com/shorts/abc123"))
      )
    ).toBe("http://www.youtube.com/shorts/abc123");
  });

  test("resolves a relative Location against the request URL", () => {
    expect(
      context.getRedirectUrl(response(302, location("/shorts/abc123?si=x")))
    ).toBe("https://www.youtube.com/shorts/abc123?si=x");
  });

  test.each(["location", "LOCATION", "Location"])(
    "matches the %p header name in any case",
    (name) => {
      const headers = [
        { name: "content-type", value: "text/html" },
        { name, value: "/shorts/abc123" },
      ];
      expect(context.getRedirectUrl(response(303, headers))).toBe(
        "https://www.youtube.com/shorts/abc123"
      );
    }
  );

  test.each([200, 204, 300, 304, 404])(
    "ignores a Location on a %p response",
    (status) => {
      expect(
        context.getRedirectUrl(response(status, location("/shorts/abc123")))
      ).toBeNull();
    }
  );

  test.each([
    ["no headers", undefined],
    ["no Location header", [{ name: "content-type", value: "text/html" }]],
    ["an empty Location", location("")],
    ["a Location that isn't a URL", location("https://[::1")],
  ])("returns null for %s", (_, headers) => {
    expect(context.getRedirectUrl(response(302, headers))).toBeNull();
  });
});

describe("ruleIdFor", () => {
  const { context } = loadBackground();

  test("is stable for a video", () => {
    expect(context.ruleIdFor("abc123")).toBe(context.ruleIdFor("abc123"));
  });

  test("differs between videos, including by case", () => {
    const ids = ["abc123", "abc124", "ABC123", "zm7tGrK-bsk"].map(
      context.ruleIdFor
    );
    expect(new Set(ids).size).toBe(ids.length);
  });

  test("is a positive 32-bit integer", () => {
    for (const videoId of ["", "a", "zm7tGrK-bsk", "_".repeat(64)]) {
      const id = context.ruleIdFor(videoId);
      expect(Number.isInteger(id)).toBe(true);
      expect(id).toBeGreaterThanOrEqual(1);
      expect(id).toBeLessThanOrEqual(2147483646);
    }
  });
});

describe("bounceRule", () => {
  const { context } = loadBackground();
  const rule = context.bounceRule("zm7tGrK-bsk");

  test("adds the fallback parameter to the Short's URL", () => {
    expect(rule.action).toEqual({
      type: "redirect",
      redirect: {
        transform: {
          queryTransform: {
            addOrReplaceParams: [{ key: "ysnp_fallback", value: "1" }],
          },
        },
      },
    });
  });

  test("matches only that Short's top-level navigations", () => {
    expect(rule.id).toBe(context.ruleIdFor("zm7tGrK-bsk"));
    expect(rule.condition).toEqual({
      urlFilter: "||youtube.com/shorts/zm7tGrK-bsk^",
      isUrlFilterCaseSensitive: true,
      resourceTypes: ["main_frame"],
    });
  });

  test("sits between rules.json's redirects and its allow rule", () => {
    const rules = JSON.parse(
      readFileSync(join(import.meta.dir, "../src/rules.json"), "utf8")
    );
    const priorities = (type) =>
      rules.filter((r) => r.action.type === type).map((r) => r.priority);
    expect(rule.priority).toBeGreaterThan(Math.max(...priorities("redirect")));
    expect(rule.priority).toBeLessThan(Math.min(...priorities("allow")));
  });
});

describe("onHeadersReceived listener", () => {
  test("listens to top-level YouTube watch pages", () => {
    expect(loadBackground().filter).toEqual({
      urls: ["*://*.youtube.com/watch*"],
      types: ["main_frame"],
    });
  });

  test("asks for the response headers", () => {
    expect(loadBackground().extraInfoSpec).toEqual(["responseHeaders"]);
  });

  test("adds a session rule when YouTube sends /watch to /shorts/", async () => {
    const bg = loadBackground();
    await bg.redirect(
      "https://www.youtube.com/watch?v=abc123",
      "https://www.youtube.com/shorts/abc123"
    );
    const rule = bg.context.bounceRule("abc123");
    expect(bg.updates).toEqual([
      { removeRuleIds: [rule.id], addRules: [rule] },
    ]);
  });

  // What YouTube sent the reporter of issue #27.
  test("handles YouTube's 303 to an http:// Short", async () => {
    const bg = loadBackground();
    await bg.redirect(
      "https://www.youtube.com/watch?v=zm7tGrK-bsk",
      "http://www.youtube.com/shorts/zm7tGrK-bsk"
    );
    expect(bg.updates).toHaveLength(1);
    expect(bg.updates[0].addRules).toEqual([
      bg.context.bounceRule("zm7tGrK-bsk"),
    ]);
  });

  test("handles a relative Location", async () => {
    const bg = loadBackground();
    await bg.redirect("https://m.youtube.com/watch?v=abc123", "/shorts/abc123");
    expect(bg.updates).toHaveLength(1);
    expect(bg.updates[0].addRules).toEqual([bg.context.bounceRule("abc123")]);
  });

  test("ignores responses that aren't redirects", async () => {
    const bg = loadBackground();
    await bg.respond(
      response(200, [{ name: "content-type", value: "text/html" }])
    );
    await bg.respond(
      response(200, [{ name: "location", value: "/shorts/abc123" }])
    );
    await bg.respond(response(200, undefined));
    expect(bg.updates).toEqual([]);
  });

  test("replaces the rule if the bounce repeats before it applies", async () => {
    const bg = loadBackground();
    for (let i = 0; i < 3; i++) {
      await bg.redirect(
        "https://www.youtube.com/watch?v=abc123",
        "https://www.youtube.com/shorts/abc123"
      );
    }
    const id = bg.context.ruleIdFor("abc123");
    expect(bg.updates).toHaveLength(3);
    for (const update of bg.updates) {
      expect(update.removeRuleIds).toEqual([id]);
      expect(update.addRules.map((r) => r.id)).toEqual([id]);
    }
  });

  test("ignores other redirects", async () => {
    const bg = loadBackground();
    await bg.redirect(
      "https://www.youtube.com/watch?v=abc123",
      "https://www.youtube.com/watch?v=abc123&pp=x"
    );
    await bg.redirect(
      "https://www.youtube.com/watch?v=abc123",
      "https://accounts.google.com/ServiceLogin"
    );
    expect(bg.updates).toEqual([]);
  });

  test("logs instead of throwing when the rule can't be added", async () => {
    const bg = loadBackground({ failUpdates: true });
    await bg.redirect(
      "https://www.youtube.com/watch?v=abc123",
      "https://www.youtube.com/shorts/abc123"
    );
    expect(bg.updates).toHaveLength(1);
    expect(bg.warnings).toHaveLength(1);
  });

  test("works with Chrome's chrome namespace", async () => {
    const bg = loadBackground({ namespace: "chrome" });
    await bg.redirect(
      "https://www.youtube.com/watch?v=abc123",
      "https://www.youtube.com/shorts/abc123"
    );
    expect(bg.updates).toHaveLength(1);
  });
});

describe("the on/off switch", () => {
  const read = (path) =>
    readFileSync(join(import.meta.dir, "..", path), "utf8");
  const constant = (source, name) =>
    source.match(new RegExp(`const ${name} = "([^"]+)";`))?.[1];
  const manifests = ["firefox", "chrome"].map((name) =>
    JSON.parse(read(`manifests/${name}.json`))
  );

  test("uses the same storage key as main.js and popup.js", () => {
    const key = constant(SOURCE, "ENABLED_KEY");
    expect(key).toBe("enabled");
    expect(constant(read("src/main.js"), "ENABLED_KEY")).toBe(key);
    expect(constant(read("src/popup.js"), "ENABLED_KEY")).toBe(key);
  });

  test("uses the same message as popup.js", () => {
    const type = constant(SOURCE, "SET_ENABLED_MESSAGE");
    expect(type).toBeString();
    expect(constant(read("src/popup.js"), "SET_ENABLED_MESSAGE")).toBe(type);
  });

  test("uses the manifests' ruleset and shortcut", () => {
    const command = constant(SOURCE, "TOGGLE_COMMAND");
    expect(constant(read("src/popup.js"), "TOGGLE_COMMAND")).toBe(command);
    for (const manifest of manifests) {
      expect(
        manifest.declarative_net_request.rule_resources.map((r) => r.id)
      ).toEqual([constant(SOURCE, "RULESET_ID")]);
      expect(Object.keys(manifest.commands)).toEqual([command]);
    }
  });

  describe("readEnabled", () => {
    test("is on when nothing is stored", async () => {
      expect(await loadBackground().context.readEnabled()).toBe(true);
    });

    test("reads the stored value", async () => {
      const bg = loadBackground({ stored: { enabled: false } });
      expect(await bg.context.readEnabled()).toBe(false);
    });

    test("is on if storage can't be read", async () => {
      const bg = loadBackground({ failStorage: true });
      expect(await bg.context.readEnabled()).toBe(true);
    });
  });

  describe("applyEnabled", () => {
    test("turning it off turns off rules.json and removes the session rules", async () => {
      const bg = loadBackground({ sessionRules: [{ id: 7 }, { id: 12 }] });
      await bg.context.applyEnabled(false);
      expect(bg.rulesets).toEqual([{ disableRulesetIds: ["shorts_redirect"] }]);
      expect(bg.updates).toEqual([{ removeRuleIds: [7, 12] }]);
      expect(bg.badges).toEqual([{ text: "OFF" }, { color: "#5f6368" }]);
    });

    test("doesn't update session rules if there are none", async () => {
      const bg = loadBackground();
      await bg.context.applyEnabled(false);
      expect(bg.updates).toEqual([]);
    });

    test("turning it on turns on rules.json and clears the badge", async () => {
      const bg = loadBackground({ sessionRules: [{ id: 7 }] });
      await bg.context.applyEnabled(true);
      expect(bg.rulesets).toEqual([{ enableRulesetIds: ["shorts_redirect"] }]);
      expect(bg.updates).toEqual([]);
      expect(bg.badges).toEqual([{ text: "" }]);
    });

    test("logs a failure and still does the rest", async () => {
      const bg = loadBackground({
        failRulesets: true,
        sessionRules: [{ id: 7 }],
      });
      await bg.context.applyEnabled(false);
      expect(bg.warnings).toHaveLength(1);
      expect(bg.updates).toEqual([{ removeRuleIds: [7] }]);
      expect(bg.badges[0]).toEqual({ text: "OFF" });
    });
  });

  test.each(["startup", "installed"])(
    "applies the stored setting on %p",
    async (name) => {
      const bg = loadBackground({ stored: { enabled: false } });
      bg.listeners[name]({ reason: "update" });
      await settle();
      expect(bg.rulesets).toEqual([{ disableRulesetIds: ["shorts_redirect"] }]);
      expect(bg.badges[0]).toEqual({ text: "OFF" });
    }
  );

  test("the popup's message turns it off and on", async () => {
    const bg = loadBackground();
    const off = await bg.message({ type: "setEnabled", enabled: false });
    expect(off).toEqual({ async: true, response: false });
    expect(bg.stored).toEqual({ enabled: false });
    expect(bg.rulesets.at(-1)).toEqual({
      disableRulesetIds: ["shorts_redirect"],
    });

    const on = await bg.message({ type: "setEnabled", enabled: true });
    expect(on.response).toBe(true);
    expect(bg.stored).toEqual({ enabled: true });
    expect(bg.rulesets.at(-1)).toEqual({
      enableRulesetIds: ["shorts_redirect"],
    });
  });

  test("answers null if the setting can't be stored", async () => {
    const bg = loadBackground();
    bg.context.browser.storage.local.set = () =>
      Promise.reject(new Error("quota"));
    const result = await bg.message({ type: "setEnabled", enabled: false });
    expect(result).toEqual({ async: true, response: null });
  });

  test("takes the message from popup.html open in a tab", async () => {
    const bg = loadBackground();
    const sender = { ...POPUP_SENDER, tab: { id: 3 } };
    const result = await bg.message(
      { type: "setEnabled", enabled: false },
      sender
    );
    expect(result.response).toBe(false);
    expect(bg.stored).toEqual({ enabled: false });
  });

  test.each([
    [
      "a content script",
      { type: "setEnabled", enabled: false },
      { tab: { id: 3 }, url: "https://www.youtube.com/shorts/abc123" },
    ],
    ["a sender with no URL", { type: "setEnabled", enabled: false }, {}],
    ["another message", { type: "other", enabled: false }, POPUP_SENDER],
    [
      "a value that isn't true or false",
      { type: "setEnabled", enabled: 0 },
      POPUP_SENDER,
    ],
    ["no message", undefined, POPUP_SENDER],
  ])("ignores %s", async (_, message, sender) => {
    const bg = loadBackground();
    const result = await bg.message(message, sender);
    expect(result.async).toBe(false);
    expect(bg.stored).toEqual({});
    expect(bg.rulesets).toEqual([]);
  });

  test("the keyboard shortcut flips it", async () => {
    const bg = loadBackground();
    await bg.command("toggle-enabled");
    expect(bg.stored).toEqual({ enabled: false });
    expect(bg.badges[0]).toEqual({ text: "OFF" });
    await bg.command("toggle-enabled");
    expect(bg.stored).toEqual({ enabled: true });
  });

  test("ignores other commands", async () => {
    const bg = loadBackground();
    await bg.command("something-else");
    expect(bg.stored).toEqual({});
  });

  test("loads without a commands API (Firefox for Android)", () => {
    expect(
      loadBackground({ commands: false }).listeners.command
    ).toBeUndefined();
  });

  test("adds no session rule while it's off", async () => {
    const bg = loadBackground({ stored: { enabled: false } });
    await bg.redirect(
      "https://www.youtube.com/watch?v=abc123",
      "https://www.youtube.com/shorts/abc123"
    );
    expect(bg.updates).toEqual([]);
  });
});
