import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import vm from "node:vm";

// src/main.js is a plain content script, not a module, so run it the way the
// browser injects it: as a classic script in its own global scope.
const SOURCE = readFileSync(join(import.meta.dir, "../src/main.js"), "utf8");

const HOME = "https://www.youtube.com/";

// A Map-backed stand-in for sessionStorage. Share one between loads to model
// the page loads of a single tab.
function createStorage() {
  const data = new Map();
  return {
    getItem: (key) => (data.has(key) ? data.get(key) : null),
    setItem: (key, value) => data.set(key, String(value)),
  };
}

// A minimal DOM element: enough for the fallback notice that main.js builds.
function createElement(tagName) {
  const el = {
    tagName: tagName.toUpperCase(),
    nodeType: 1,
    attributes: {},
    children: [],
    listeners: {},
    parent: null,
    textContent: "",
    setAttribute: (name, value) => (el.attributes[name] = String(value)),
    getAttribute: (name) => el.attributes[name] ?? null,
    addEventListener: (type, fn) => (el.listeners[type] = fn),
    append: (...nodes) => {
      for (const node of nodes) {
        node.parent = el;
        el.children.push(node);
      }
    },
    remove: () => {
      if (!el.parent) return;
      el.parent.children = el.parent.children.filter((c) => c !== el);
      el.parent = null;
    },
    attachShadow: () => (el.shadowRoot = createElement("#shadow-root")),
  };
  return el;
}

// Every element in a tree, including shadow roots.
function descendants(el) {
  const kids = [...el.children, ...(el.shadowRoot ? [el.shadowRoot] : [])];
  return kids.flatMap((kid) => [kid, ...descendants(kid)]);
}

// A stand-in for YouTube's app element, which records the events dispatched on
// it: <ytd-app> on the desktop site, or <ytm-app> on m.youtube.com.
function createApp(localName = "ytd-app") {
  const dispatched = [];
  return {
    localName,
    dispatched,
    dispatchEvent: (event) => dispatched.push(event),
  };
}

// Just enough of window and document for main.js's top-level code. Records
// every location.replace() and exposes the listeners it registers. Pass `app`
// (from createApp) for YouTube's app element; without it the page has none.
// Date.now() reads a clock that only moves with tick().
function loadContentScript(
  href,
  {
    storage = createStorage(),
    readyState = "loading",
    userAgent = "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:159.0) Gecko/20100101 Firefox/159.0",
    extensionApi = { runtime: { getManifest: () => ({ version: "1.6.2" }) } },
    app = null,
    cloneInto = undefined,
    now = 1_000_000,
    // "hidden" for a tab opened in the background.
    visibilityState = "visible",
    // The anchors on the page, which document.querySelectorAll() returns.
    links = [],
  } = {}
) {
  let current = new URL(href);
  let currentApp = app;
  let clock = now;
  const replaced = [];
  const listeners = { document: {}, window: {} };
  const addListener = (target) => (type, fn) =>
    (listeners[target][type] ??= []).push(fn);
  const callListeners = (target, type, event) => {
    for (const fn of [...(listeners[target][type] ?? [])]) fn(event);
  };
  const timers = [];
  const body = createElement("body");
  let onMutations = null;
  // Events main.js dispatched on the window.
  const windowEvents = [];

  const context = {
    URL,
    URLSearchParams,
    Date: { now: () => clock },
    CustomEvent: class {
      constructor(type, init = {}) {
        this.type = type;
        Object.assign(this, init);
      }
    },
    sessionStorage: storage,
    location: {
      get href() {
        return current.href;
      },
      get pathname() {
        return current.pathname;
      },
      get origin() {
        return current.origin;
      },
      replace: (url) => replaced.push(String(url)),
    },
    history: {
      replaceState: (_state, _title, url) => (current = new URL(url, current)),
    },
    setTimeout: (fn, ms) => timers.push({ fn, ms, cancelled: false }) - 1,
    clearTimeout: (id) => {
      if (timers[id]) timers[id].cancelled = true;
    },
    navigator: { userAgent },
    browser: extensionApi,
    addEventListener: addListener("window"),
    dispatchEvent: (event) => windowEvents.push(event),
    document: {
      nodeType: 9,
      readyState,
      visibilityState,
      documentElement: {},
      body,
      addEventListener: addListener("document"),
      // Handles a selector list like "ytd-app, ytm-app".
      querySelector: (selector) =>
        currentApp &&
        selector.split(",").some((s) => s.trim() === currentApp.localName)
          ? currentApp
          : null,
      querySelectorAll: () => links,
      createElement,
      getElementById: (id) =>
        descendants(body).find((el) => el.id === id) ?? null,
    },
    MutationObserver: class {
      constructor(callback) {
        onMutations = callback;
      }
      observe() {}
    },
  };
  context.window = context;
  // Firefox gives content scripts cloneInto(); Chrome doesn't.
  if (cloneInto) context.cloneInto = cloneInto;
  vm.createContext(context);
  vm.runInContext(SOURCE, context);

  // Run the timers that are still waiting, optionally only those of one delay.
  const runTimers = (ms) => {
    for (const timer of [...timers]) {
      if (timer.cancelled || (ms !== undefined && timer.ms !== ms)) continue;
      timer.cancelled = true;
      timer.fn();
    }
  };

  return {
    context,
    replaced,
    windowEvents,
    timers,
    runTimers,
    // The delays of the timers that are still waiting.
    get waiting() {
      return timers.filter((t) => !t.cancelled).map((t) => t.ms);
    },
    get href() {
      return current.href;
    },
    // The fallback notice, or null if it isn't on the page.
    get notice() {
      return context.document.getElementById(
        "youtube-shorts-normal-player-notice"
      );
    },
    // YouTube's router changes the URL without loading a new page.
    setUrl: (next) => (current = new URL(next, current)),
    // Move the clock that Date.now() reads.
    tick: (ms) => (clock += ms),
    fire: (type, detail) => callListeners("document", type, { detail }),
    // An event fired on the window, like m.youtube.com's state-navigatestart.
    fireWindow: (type, detail) => callListeners("window", type, { detail }),
    // Like a browser, readyState changes before DOMContentLoaded fires.
    domReady: () => {
      context.document.readyState = "interactive";
      callListeners("document", "DOMContentLoaded", {});
    },
    // The window's load event, after everything on the page has loaded.
    load: () => {
      context.document.readyState = "complete";
      callListeners("window", "load", {});
    },
    // Something sent the page elsewhere while it was loading, as BlockTube's
    // "Block Youtube Shorts videos" option does. Firefox stops the page where it
    // is, sets readyState to "complete", and fires DOMContentLoaded, but never load.
    cutShort: () => {
      context.document.readyState = "complete";
      callListeners("document", "DOMContentLoaded", {});
    },
    // YouTube's app element appears on the page (from createApp).
    setApp: (next) => (currentApp = next),
    pageshow: (persisted) => callListeners("window", "pageshow", { persisted }),
    // The user switched to the tab ("visible") or away from it ("hidden").
    setVisibility: (state) => {
      context.document.visibilityState = state;
      callListeners("document", "visibilitychange", {});
    },
    // The back or forward button, inside YouTube's app.
    popstate: (next) => {
      current = new URL(next, current);
      callListeners("window", "popstate", {});
    },
    mutate: (mutations = []) => onMutations(mutations),
  };
}

// The text, links, and buttons inside the notice.
function noticeParts(notice) {
  const all = descendants(notice);
  return {
    text: all.map((el) => el.textContent).join(" "),
    links: all.filter((el) => el.tagName === "A"),
    button: all.find((el) => el.tagName === "BUTTON"),
  };
}

// A minimal element with an href attribute.
function anchor(href) {
  const attrs = { href };
  return {
    nodeType: 1,
    getAttribute: (name) => attrs[name] ?? null,
    setAttribute: (name, value) => (attrs[name] = value),
    matches: () => (attrs.href ?? "").includes("/shorts/"),
    querySelectorAll: () => [],
  };
}

// Storage for a tab where main.js already reloaded these Shorts once, because
// their in-page navigation failed. On the next page, a failure shows the notice.
function reloadedTab(...videoIds) {
  const storage = createStorage();
  for (const id of videoIds) {
    const url = `https://www.youtube.com/shorts/${id}?ysnp_fallback=1`;
    const page = loadContentScript(url, {
      storage,
      app: createApp(),
      readyState: "complete",
    });
    page.fire("yt-navigate-finish");
    page.runTimers(8000);
    expect(page.replaced).toEqual([url]);
  }
  return storage;
}

describe("getShortsVideoId", () => {
  const { context } = loadContentScript(HOME);

  test.each([
    ["/shorts/abc123", "abc123"],
    ["/shorts/abc-_123/extra", "abc-_123"],
    ["/shorts/", null],
    ["/shorts", null],
    ["/@chan/shorts", null],
    ["/watch", null],
    ["", null],
  ])("%p -> %p", (pathname, expected) => {
    expect(context.getShortsVideoId(pathname)).toBe(expected);
  });
});

describe("toWatchUrl", () => {
  const { context } = loadContentScript(HOME);
  const watch = (href) => context.toWatchUrl(href)?.href ?? null;

  test("resolves relative URLs against the current origin", () => {
    expect(watch("/shorts/abc123")).toBe(
      "https://www.youtube.com/watch?v=abc123"
    );
  });

  test("keeps the target's own query and hash", () => {
    expect(watch("/shorts/abc123?feature=share#x")).toBe(
      "https://www.youtube.com/watch?feature=share&v=abc123#x"
    );
  });

  test("keeps the target's host", () => {
    expect(watch("https://m.youtube.com/shorts/abc123")).toBe(
      "https://m.youtube.com/watch?v=abc123"
    );
    expect(watch("https://youtube.com/shorts/abc123")).toBe(
      "https://youtube.com/watch?v=abc123"
    );
  });

  test.each([
    "https://example.com/shorts/abc123",
    "https://notyoutube.com/shorts/abc123",
    "https://www.youtube.com.example.com/shorts/abc123",
    "/shorts/",
    "/@chan/shorts/",
    "/watch?v=abc123",
    "http://[invalid",
  ])("ignores %p", (href) => {
    expect(watch(href)).toBeNull();
  });
});

describe("initial page load", () => {
  test("redirects a Short and keeps its query", () => {
    const page = loadContentScript(
      "https://www.youtube.com/shorts/abc123?feature=share"
    );
    expect(page.replaced).toEqual([
      "https://www.youtube.com/watch?feature=share&v=abc123",
    ]);
  });

  test.each([
    HOME,
    "https://www.youtube.com/watch?v=abc123",
    "https://www.youtube.com/shorts/",
    "https://www.youtube.com/@chan/shorts",
  ])("leaves %p alone", (href) => {
    expect(loadContentScript(href).replaced).toEqual([]);
  });
});

describe("yt-navigate-start (desktop SPA navigation)", () => {
  test("redirects to the target without the current page's query", () => {
    // The event can fire before YouTube updates the URL, so location still
    // holds the page being left.
    const page = loadContentScript(
      "https://www.youtube.com/results?search_query=cats"
    );
    page.fire("yt-navigate-start", { url: "/shorts/abc123" });
    expect(page.replaced).toEqual(["https://www.youtube.com/watch?v=abc123"]);
  });

  test("doesn't carry over a playlist or start time", () => {
    const page = loadContentScript(
      "https://www.youtube.com/watch?v=old&list=PL1&index=3&t=45s"
    );
    page.fire("yt-navigate-start", { url: "/shorts/abc123" });
    expect(page.replaced).toEqual(["https://www.youtube.com/watch?v=abc123"]);
  });

  test("accepts an absolute URL", () => {
    const page = loadContentScript(HOME);
    page.fire("yt-navigate-start", {
      url: "https://www.youtube.com/shorts/abc123",
    });
    expect(page.replaced).toEqual(["https://www.youtube.com/watch?v=abc123"]);
  });

  test.each([
    ["no detail", null],
    ["no url", {}],
    ["a non-string url", { url: 42 }],
    ["the Shorts feed", { url: "/shorts/" }],
    ["a watch page", { url: "/watch?v=abc123" }],
  ])("ignores %s", (_name, detail) => {
    const page = loadContentScript(HOME);
    page.fire("yt-navigate-start", detail);
    expect(page.replaced).toEqual([]);
  });
});

describe("URL check on DOM mutations", () => {
  test("redirects navigations that fire no YouTube event (m.youtube.com)", () => {
    const page = loadContentScript("https://m.youtube.com/@chan/shorts");
    page.setUrl("/shorts/abc123");
    page.mutate();
    expect(page.replaced).toEqual(["https://m.youtube.com/watch?v=abc123"]);
  });

  test("redirects when yt-navigate-start's detail can't be read", () => {
    const page = loadContentScript(HOME);
    page.fire("yt-navigate-start", null);
    page.setUrl("/shorts/abc123");
    page.mutate();
    expect(page.replaced).toEqual(["https://www.youtube.com/watch?v=abc123"]);
  });

  test("redirects only once for one navigation", () => {
    const page = loadContentScript(HOME);
    page.fire("yt-navigate-start", { url: "/shorts/abc123" });
    page.setUrl("/shorts/abc123");
    for (let i = 0; i < 5; i++) page.mutate();
    expect(page.replaced).toHaveLength(1);
  });

  test("leaves non-Shorts pages alone", () => {
    const page = loadContentScript(HOME);
    page.setUrl("/shorts/");
    page.mutate();
    page.setUrl("/watch?v=abc123");
    page.mutate();
    expect(page.replaced).toEqual([]);
  });
});

describe("pageshow (back/forward cache)", () => {
  test("redirects a restored Shorts page", () => {
    const page = loadContentScript(HOME);
    page.setUrl("/shorts/abc123");
    page.pageshow(true);
    expect(page.replaced).toEqual(["https://www.youtube.com/watch?v=abc123"]);
  });

  test("ignores a normal page load", () => {
    const page = loadContentScript(HOME);
    page.setUrl("/shorts/abc123");
    page.pageshow(false);
    expect(page.replaced).toEqual([]);
  });

  test("lets a restored page open the same Short again", () => {
    const page = loadContentScript(HOME);
    page.fire("yt-navigate-start", { url: "/shorts/abc123" });
    page.pageshow(true);
    page.fire("yt-navigate-start", { url: "/shorts/abc123" });
    expect(page.replaced).toHaveLength(2);
  });
});

describe("redirect loop guard", () => {
  const SHORT = "https://www.youtube.com/shorts/abc123";

  test("stops the third redirect of the same video in a row", () => {
    // Each redirect loads a new page, like a /watch -> /shorts bounce would.
    const storage = createStorage();
    const counts = [1, 2, 3].map(
      () => loadContentScript(SHORT, { storage }).replaced.length
    );
    expect(counts).toEqual([1, 1, 0]);
  });

  test("uses a sliding window, so slow loops are caught too", () => {
    const { context } = loadContentScript(HOME);
    expect(context.isRedirectLoop("abc", 0)).toBe(false);
    expect(context.isRedirectLoop("abc", 9000)).toBe(false);
    expect(context.isRedirectLoop("abc", 18000)).toBe(true);
  });

  test("allows the video again once the window has passed", () => {
    const { context } = loadContentScript(HOME);
    context.isRedirectLoop("abc", 0);
    context.isRedirectLoop("abc", 1000);
    expect(context.isRedirectLoop("abc", 2000)).toBe(true);
    expect(context.isRedirectLoop("abc", 11001)).toBe(false);
  });

  test("counts each video separately", () => {
    const { context } = loadContentScript(HOME);
    context.isRedirectLoop("abc", 0);
    context.isRedirectLoop("abc", 1);
    expect(context.isRedirectLoop("xyz", 2)).toBe(false);
    expect(context.isRedirectLoop("abc", 3)).toBe(false);
  });

  test("still redirects when storage is blocked", () => {
    const blocked = {
      getItem() {
        throw new Error("blocked");
      },
      setItem() {
        throw new Error("blocked");
      },
    };
    const counts = [1, 2, 3].map(
      () => loadContentScript(SHORT, { storage: blocked }).replaced.length
    );
    expect(counts).toEqual([1, 1, 1]);
  });

  test("ignores a corrupt record", () => {
    const storage = createStorage();
    storage.setItem("youtubeShortsNormalPlayer:lastRedirect", "{not json");
    expect(loadContentScript(SHORT, { storage }).replaced).toHaveLength(1);
  });
});

describe("rewriteAnchor", () => {
  const { context } = loadContentScript(HOME);
  const rewrite = (href) => {
    const a = anchor(href);
    context.rewriteAnchor(a);
    return a.getAttribute("href");
  };

  test.each([
    ["/shorts/abc123", "/watch?v=abc123"],
    ["/shorts/abc123?feature=share#x", "/watch?feature=share&v=abc123#x"],
    [
      "https://www.youtube.com/shorts/abc123",
      "https://www.youtube.com/watch?v=abc123",
    ],
    [
      "https://m.youtube.com/shorts/abc123",
      "https://m.youtube.com/watch?v=abc123",
    ],
  ])("rewrites %p to %p", (href, expected) => {
    expect(rewrite(href)).toBe(expected);
  });

  test.each([
    "https://example.com/shorts/abc123",
    "/shorts/",
    "/@chan/shorts",
    "/@chan/shorts/",
    "/watch?v=abc123",
  ])("leaves %p alone", (href) => {
    expect(rewrite(href)).toBe(href);
  });

  test("leaves an anchor without an href alone", () => {
    expect(rewrite(null)).toBeNull();
  });
});

describe("MutationObserver link rewriting", () => {
  test("rewrites an anchor whose href changed", () => {
    const page = loadContentScript(HOME);
    const a = anchor("/shorts/abc123");
    page.mutate([{ type: "attributes", target: a }]);
    expect(a.getAttribute("href")).toBe("/watch?v=abc123");
  });

  test("rewrites anchors inside added nodes and skips text nodes", () => {
    const page = loadContentScript(HOME);
    const inner = anchor("/shorts/abc123");
    const container = {
      nodeType: 1,
      matches: () => false,
      querySelectorAll: () => [inner],
    };
    page.mutate([
      { type: "childList", addedNodes: [{ nodeType: 3 }, container] },
    ]);
    expect(inner.getAttribute("href")).toBe("/watch?v=abc123");
  });
});

describe("Shorts player fallback (YouTube sends /watch back to /shorts/)", () => {
  const LET_THROUGH = "https://www.youtube.com/shorts/abc123?ysnp_fallback=1";

  test("leaves a Short that background.js let through on the Shorts player", () => {
    const page = loadContentScript(LET_THROUGH);
    expect(page.replaced).toEqual([]);
  });

  test("removes the fallback parameter from the address bar", () => {
    expect(loadContentScript(LET_THROUGH).href).toBe(
      "https://www.youtube.com/shorts/abc123"
    );
    expect(
      loadContentScript(
        "https://www.youtube.com/shorts/abc123?si=x&ysnp_fallback=1&t=3"
      ).href
    ).toBe("https://www.youtube.com/shorts/abc123?si=x&t=3");
  });

  test("ignores the parameter outside a Short", () => {
    const page = loadContentScript(
      "https://www.youtube.com/watch?v=abc123&ysnp_fallback=1"
    );
    expect(page.href).toContain("ysnp_fallback=1");
    page.setUrl("/shorts/xyz789");
    page.mutate();
    expect(page.replaced).toEqual(["https://www.youtube.com/watch?v=xyz789"]);
  });

  test("stops redirecting later Shorts in the same page", () => {
    const page = loadContentScript(LET_THROUGH);
    page.setUrl("/shorts/xyz789");
    page.mutate();
    page.fire("yt-navigate-start", { url: "/shorts/def456" });
    page.pageshow(true);
    expect(page.replaced).toEqual([]);
  });

  test("stops redirecting Shorts in later page loads of the tab", () => {
    const storage = createStorage();
    loadContentScript(LET_THROUGH, { storage });
    const later = loadContentScript(HOME, { storage });
    later.fire("yt-navigate-start", { url: "/shorts/xyz789" });
    expect(later.replaced).toEqual([]);
    expect(
      loadContentScript("https://www.youtube.com/shorts/xyz789", { storage })
        .replaced
    ).toEqual([]);
  });

  test("still rewrites links, so a new tab tries the normal player again", () => {
    const page = loadContentScript(LET_THROUGH);
    const a = anchor("/shorts/xyz789");
    page.mutate([{ type: "attributes", target: a }]);
    expect(a.getAttribute("href")).toBe("/watch?v=xyz789");
  });

  test("starts when the loop guard stops a bounce inside the page", () => {
    const storage = createStorage();
    const SHORT = "https://www.youtube.com/shorts/abc123";
    loadContentScript(SHORT, { storage });
    loadContentScript(SHORT, { storage });
    const third = loadContentScript(SHORT, { storage });
    expect(third.replaced).toEqual([]);
    third.domReady();
    third.load();
    expect(third.notice).not.toBeNull();

    // Other Shorts in the tab now stay on the Shorts player too.
    const next = loadContentScript("https://www.youtube.com/shorts/xyz789", {
      storage,
    });
    expect(next.replaced).toEqual([]);
  });

  test("doesn't affect other tabs", () => {
    loadContentScript(LET_THROUGH);
    const other = loadContentScript("https://www.youtube.com/shorts/xyz789");
    expect(other.replaced).toEqual(["https://www.youtube.com/watch?v=xyz789"]);
  });

  test("works for the page when storage is blocked", () => {
    const blocked = {
      getItem() {
        throw new Error("blocked");
      },
      setItem() {
        throw new Error("blocked");
      },
    };
    const page = loadContentScript(LET_THROUGH, { storage: blocked });
    page.setUrl("/shorts/xyz789");
    page.mutate();
    expect(page.replaced).toEqual([]);
    page.domReady();
    page.load();
    expect(page.notice).not.toBeNull();
  });
});

describe("in-page navigation to the normal player (bounced tabs)", () => {
  const LET_THROUGH = "https://www.youtube.com/shorts/abc123?ysnp_fallback=1";
  // The videos main.js asked YouTube's app to open, in order.
  const opened = (app) =>
    app.dispatched
      .filter((e) => e.type === "yt-navigate")
      .map((e) => e.detail.endpoint.watchEndpoint.videoId);

  // A page that background.js let through, after YouTube's app has started. It's
  // the page after main.js reloaded the Short once, so a failure shows the notice.
  // "automatic reload" below covers the first try.
  function landed(options = {}) {
    const app = createApp();
    const page = loadContentScript(LET_THROUGH, {
      app,
      storage: reloadedTab("abc123"),
      ...options,
    });
    page.domReady();
    page.fire("yt-navigate-finish");
    return { app, page };
  }

  test("opens a Short that background.js let through in the normal player", () => {
    const { app, page } = landed();
    expect(page.replaced).toEqual([]);
    expect(app.dispatched).toHaveLength(1);
    const [event] = app.dispatched;
    expect(event.type).toBe("yt-navigate");
    expect(event.bubbles).toBe(true);
    expect(event.composed).toBe(true);
    expect(event.detail).toEqual({
      endpoint: {
        commandMetadata: {
          webCommandMetadata: {
            url: "/watch?v=abc123",
            webPageType: "WEB_PAGE_TYPE_WATCH",
            rootVe: 3832,
          },
        },
        watchEndpoint: { videoId: "abc123" },
      },
    });
  });

  test("waits for YouTube's app to finish starting", () => {
    const app = createApp();
    const page = loadContentScript(LET_THROUGH, { app });
    page.domReady();
    expect(app.dispatched).toEqual([]);
    page.fire("yt-navigate-finish");
    expect(opened(app)).toEqual(["abc123"]);
  });

  test("doesn't show the notice when the normal player opens", () => {
    const { page } = landed();
    page.setUrl("/watch?v=abc123");
    page.fire("yt-navigate-finish");
    expect(page.waiting).toEqual([]);
    page.runTimers();
    expect(page.notice).toBeNull();
  });

  test("shows the notice if YouTube keeps the Short on the Shorts player", () => {
    const { page } = landed();
    expect(page.waiting).toEqual([8000]);
    page.runTimers(8000);
    expect(page.notice).not.toBeNull();
  });

  test("shows the notice if YouTube's app never starts", () => {
    const app = createApp();
    const page = loadContentScript(LET_THROUGH, {
      app,
      storage: reloadedTab("abc123"),
    });
    page.domReady();
    expect(page.waiting).toEqual([10000]);
    page.runTimers(10000);
    expect(app.dispatched).toEqual([]);
    expect(page.notice).not.toBeNull();
  });

  test("shows the notice right away without <ytd-app> or <ytm-app>", () => {
    const page = loadContentScript(LET_THROUGH, { readyState: "complete" });
    expect(page.notice).not.toBeNull();
    expect(page.waiting).toEqual([30000]);
  });

  test("decides there's no app only once the page has loaded", () => {
    const page = loadContentScript(LET_THROUGH);
    page.domReady();
    expect(page.notice).toBeNull();
    expect(page.waiting).toEqual([]);
    page.load();
    expect(page.notice).not.toBeNull();
    expect(page.replaced).toEqual([]);
  });

  test("doesn't show the notice when another extension sends the page elsewhere", () => {
    const page = loadContentScript(LET_THROUGH);
    page.cutShort();
    expect(page.notice).toBeNull();
    expect(page.replaced).toEqual([]);
    expect(page.waiting).toEqual([]);
  });

  test("opens the Short if YouTube's app is there once the page has loaded", () => {
    const app = createApp();
    const page = loadContentScript(LET_THROUGH);
    page.domReady();
    page.setApp(app);
    page.load();
    expect(app.dispatched).toEqual([]);
    page.fire("yt-navigate-finish");
    expect(opened(app)).toEqual(["abc123"]);
    expect(page.notice).toBeNull();
  });

  test("opens later Shorts in the tab once YouTube's navigation finishes", () => {
    const { app, page } = landed();
    page.setUrl("/watch?v=abc123");
    page.fire("yt-navigate-finish");

    page.fire("yt-navigate-start", { url: "/shorts/xyz789" });
    expect(opened(app)).toEqual(["abc123"]);
    page.setUrl("/shorts/xyz789");
    page.fire("yt-navigate-finish");
    expect(opened(app)).toEqual(["abc123", "xyz789"]);
    expect(page.replaced).toEqual([]);
  });

  test("opens a Short found by the URL check right away when YouTube is idle", () => {
    const { app, page } = landed();
    page.setUrl("/watch?v=abc123");
    page.fire("yt-navigate-finish");
    page.setUrl("/shorts/xyz789");
    page.mutate();
    expect(opened(app)).toEqual(["abc123", "xyz789"]);
  });

  test("can open the same Short again later after it worked", () => {
    const { app, page } = landed();
    page.setUrl("/watch?v=abc123");
    page.fire("yt-navigate-finish");
    page.tick(10000);
    page.setUrl("/shorts/abc123");
    page.mutate();
    expect(opened(app)).toEqual(["abc123", "abc123"]);
    expect(page.notice).toBeNull();
  });

  test("shows the notice if YouTube sends the Short back right after it opened", () => {
    const { app, page } = landed();
    page.setUrl("/watch?v=abc123");
    page.fire("yt-navigate-finish");

    // YouTube's app moves on to the Shorts player by itself.
    page.tick(3000);
    page.fire("yt-navigate-start", { url: "/shorts/abc123" });
    page.setUrl("/shorts/abc123");
    page.fire("yt-navigate-finish");
    page.mutate();
    expect(opened(app)).toEqual(["abc123"]);
    expect(page.notice).not.toBeNull();

    // And doesn't try that Short again on this page.
    page.tick(60000);
    page.fire("yt-navigate-start", { url: "/shorts/abc123" });
    page.fire("yt-navigate-finish");
    expect(opened(app)).toEqual(["abc123"]);
  });

  test("notices a quick bounce back found by the URL check too", () => {
    const { app, page } = landed();
    page.setUrl("/watch?v=abc123");
    page.fire("yt-navigate-finish");
    page.setUrl("/shorts/abc123");
    page.mutate();
    expect(opened(app)).toEqual(["abc123"]);
    expect(page.notice).not.toBeNull();
  });

  test("drops a waiting in-page navigation when the user goes somewhere else", () => {
    const { app, page } = landed();
    page.setUrl("/watch?v=abc123");
    page.fire("yt-navigate-finish");

    // A click on a Short, then on a video before YouTube's app got there.
    page.fire("yt-navigate-start", { url: "/shorts/xyz789" });
    page.fire("yt-navigate-start", { url: "/watch?v=other11" });
    page.setUrl("/watch?v=other11");
    page.fire("yt-navigate-finish");
    expect(opened(app)).toEqual(["abc123"]);
    expect(page.waiting).toEqual([]);
    expect(page.notice).toBeNull();

    // That Short still opens when clicked again.
    page.fire("yt-navigate-start", { url: "/shorts/xyz789" });
    page.setUrl("/shorts/xyz789");
    page.fire("yt-navigate-finish");
    expect(opened(app)).toEqual(["abc123", "xyz789"]);
  });

  test("keeps a waiting in-page navigation when YouTube's navigation is to that Short", () => {
    const app = createApp();
    const page = loadContentScript(LET_THROUGH, { app });
    page.domReady();
    page.fire("yt-navigate-start", { url: "/shorts/abc123" });
    page.fire("yt-navigate-finish");
    expect(opened(app)).toEqual(["abc123"]);
  });

  test("drops a waiting in-page navigation for the back button", () => {
    const { app, page } = landed();
    page.setUrl("/watch?v=abc123");
    page.fire("yt-navigate-finish");

    page.fire("yt-navigate-start", { url: "/shorts/xyz789" });
    page.popstate("/shorts/xyz789");
    page.fire("yt-navigate-start", { url: "/shorts/xyz789" });
    page.fire("yt-navigate-finish");
    expect(opened(app)).toEqual(["abc123"]);
    expect(page.notice).toBeNull();
  });

  test("stops checking when the user goes somewhere else first", () => {
    const { app, page } = landed();
    page.fire("yt-navigate-start", { url: "/watch?v=other11" });
    page.setUrl("/watch?v=other11");
    page.fire("yt-navigate-finish");
    expect(page.waiting).toEqual([]);
    expect(page.notice).toBeNull();

    // The Short can be opened again, since it wasn't refused.
    page.fire("yt-navigate-start", { url: "/shorts/abc123" });
    page.setUrl("/shorts/abc123");
    page.fire("yt-navigate-finish");
    expect(opened(app)).toEqual(["abc123", "abc123"]);
  });

  test("stops checking when the back button is pressed first", () => {
    const { page } = landed();
    page.popstate("/watch?v=other11");
    page.fire("yt-navigate-start", { url: "/watch?v=other11" });
    page.fire("yt-navigate-finish");
    expect(page.waiting).toEqual([]);
    expect(page.notice).toBeNull();
  });

  test("waits for a slow normal player instead of showing the notice", () => {
    const { page } = landed();
    // YouTube starts opening the normal player but takes a while.
    page.fire("yt-navigate-start", { url: "/watch?v=abc123" });
    page.runTimers(8000);
    expect(page.notice).toBeNull();
    page.setUrl("/watch?v=abc123");
    page.fire("yt-navigate-finish");
    expect(page.notice).toBeNull();
  });

  test("shows the notice if a slow navigation ends on the Shorts player", () => {
    const { page } = landed();
    page.fire("yt-navigate-start", { url: "/watch?v=abc123" });
    page.runTimers(8000);
    page.fire("yt-navigate-finish");
    expect(page.notice).not.toBeNull();
  });

  test("shows the notice if YouTube opens the Short in the Shorts player instead", () => {
    const { app, page } = landed();
    page.fire("yt-navigate-start", { url: "/watch?v=abc123" });
    page.fire("yt-navigate-start", { url: "/shorts/abc123" });
    page.fire("yt-navigate-finish");
    expect(page.notice).toBeNull();
    page.runTimers(8000);
    expect(page.notice).not.toBeNull();
    expect(opened(app)).toEqual(["abc123"]);
  });

  test("doesn't try a Short again on the page after YouTube refused it", () => {
    const { app, page } = landed();
    page.runTimers(8000);

    // Another Short works...
    page.fire("yt-navigate-start", { url: "/shorts/xyz789" });
    page.setUrl("/shorts/xyz789");
    page.fire("yt-navigate-finish");
    page.setUrl("/watch?v=xyz789");
    page.fire("yt-navigate-finish");
    // ...but the refused one stays on the Shorts player.
    page.fire("yt-navigate-start", { url: "/shorts/abc123" });
    page.fire("yt-navigate-finish");
    expect(opened(app)).toEqual(["abc123", "xyz789"]);
  });

  test("leaves a Short reached with the back button on the Shorts player", () => {
    const { app, page } = landed();
    page.setUrl("/watch?v=abc123");
    page.fire("yt-navigate-finish");

    page.popstate("/shorts/abc123");
    page.fire("yt-navigate-start", { url: "/shorts/abc123" });
    page.mutate();
    page.fire("yt-navigate-finish");
    page.mutate();
    expect(opened(app)).toEqual(["abc123"]);
    expect(page.replaced).toEqual([]);
    expect(page.notice).toBeNull();

    // A Short opened afterwards is handled again.
    page.fire("yt-navigate-start", { url: "/shorts/xyz789" });
    page.fire("yt-navigate-finish");
    expect(opened(app)).toEqual(["abc123", "xyz789"]);
  });

  test("leaves a back-button Short alone when YouTube's event can't be read", () => {
    const { app, page } = landed();
    page.setUrl("/watch?v=abc123");
    page.fire("yt-navigate-finish");

    page.popstate("/shorts/abc123");
    page.fire("yt-navigate-start", null);
    page.mutate();
    page.fire("yt-navigate-finish");
    page.mutate();
    expect(opened(app)).toEqual(["abc123"]);
    expect(page.notice).toBeNull();
  });

  test("opens a Short clicked right after the back button", () => {
    const { app, page } = landed();
    page.setUrl("/watch?v=abc123");
    page.fire("yt-navigate-finish");

    page.popstate("/watch?v=other11");
    page.fire("yt-navigate-start", { url: "/watch?v=other11" });
    // Clicked before that navigation finished.
    page.fire("yt-navigate-start", { url: "/shorts/xyz789" });
    page.setUrl("/shorts/xyz789");
    page.fire("yt-navigate-finish");
    expect(opened(app)).toEqual(["abc123", "xyz789"]);
  });

  test("is also used when the loop guard stops a bounce inside the page", () => {
    const storage = createStorage();
    const SHORT = "https://www.youtube.com/shorts/abc123";
    loadContentScript(SHORT, { storage });
    loadContentScript(SHORT, { storage });
    const app = createApp();
    const third = loadContentScript(SHORT, { storage, app });
    expect(third.replaced).toEqual([]);
    third.domReady();
    third.fire("yt-navigate-finish");
    expect(opened(app)).toEqual(["abc123"]);
  });

  test("copies the event detail into the page in Firefox", () => {
    const clones = [];
    const { app, page } = landed({
      cloneInto: (obj, scope) => {
        clones.push({ obj, scope });
        return { cloned: obj };
      },
    });
    expect(clones).toHaveLength(1);
    // Copied into the page's window.
    expect(clones[0].scope).toBe(vm.runInContext("window", page.context));
    expect(app.dispatched[0].detail).toEqual({ cloned: clones[0].obj });
  });

  test("isn't used in tabs where the normal player works", () => {
    const app = createApp();
    const page = loadContentScript("https://www.youtube.com/shorts/abc123", {
      app,
    });
    page.domReady();
    page.fire("yt-navigate-finish");
    page.fire("yt-navigate-start", { url: "/shorts/xyz789" });
    page.fire("yt-navigate-finish");
    expect(app.dispatched).toEqual([]);
    expect(page.replaced).toEqual([
      "https://www.youtube.com/watch?v=abc123",
      "https://www.youtube.com/watch?v=xyz789",
    ]);
  });

  test("doesn't wait for the page to load on the desktop site", () => {
    const app = createApp();
    const page = loadContentScript(LET_THROUGH, { app });
    page.domReady();
    page.fire("yt-navigate-finish");
    expect(page.context.document.readyState).toBe("interactive");
    expect(opened(app)).toEqual(["abc123"]);
  });
});

describe("in-page navigation on m.youtube.com (bounced tabs)", () => {
  const LET_THROUGH = "https://m.youtube.com/shorts/abc123?ysnp_fallback=1";
  // The videos main.js asked m.youtube.com's app to open, in order.
  const opened = (page) =>
    page.windowEvents
      .filter((e) => e.type === "navigate")
      .map((e) => e.detail.endpoint.watchEndpoint.videoId);

  // A page that background.js let through, after m.youtube.com's app has started
  // and the page has loaded. Like the desktop one, it's the page after main.js
  // reloaded the Short once.
  function landed(options = {}) {
    const app = createApp("ytm-app");
    const page = loadContentScript(LET_THROUGH, {
      app,
      storage: reloadedTab("abc123"),
      ...options,
    });
    page.domReady();
    page.fireWindow("state-navigateend", { href: "/shorts/abc123" });
    page.load();
    return { app, page };
  }

  test("opens a Short that background.js let through in the normal player", () => {
    const { app, page } = landed();
    expect(page.replaced).toEqual([]);
    expect(app.dispatched).toEqual([]);
    expect(page.windowEvents).toHaveLength(1);
    const [event] = page.windowEvents;
    expect(event.type).toBe("navigate");
    expect(event.detail).toEqual({
      href: "/watch?v=abc123",
      endpoint: {
        commandMetadata: {
          webCommandMetadata: {
            url: "/watch?v=abc123",
            webPageType: "WEB_PAGE_TYPE_WATCH",
            rootVe: 3832,
          },
        },
        watchEndpoint: { videoId: "abc123" },
      },
    });
  });

  test("waits for the page to load after YouTube's app has started", () => {
    const app = createApp("ytm-app");
    const page = loadContentScript(LET_THROUGH, { app });
    page.domReady();
    page.fireWindow("state-navigateend", { href: "/shorts/abc123" });
    expect(opened(page)).toEqual([]);
    page.load();
    expect(opened(page)).toEqual(["abc123"]);
  });

  test("waits for YouTube's app to start after the page has loaded", () => {
    const app = createApp("ytm-app");
    const page = loadContentScript(LET_THROUGH, { app });
    page.domReady();
    page.load();
    expect(opened(page)).toEqual([]);
    page.fireWindow("state-navigateend", { href: "/shorts/abc123" });
    expect(opened(page)).toEqual(["abc123"]);
  });

  test("doesn't wait for a load event if the page had already loaded", () => {
    const app = createApp("ytm-app");
    const page = loadContentScript(LET_THROUGH, {
      app,
      readyState: "complete",
    });
    page.fireWindow("state-navigateend", { href: "/shorts/abc123" });
    expect(opened(page)).toEqual(["abc123"]);
  });

  test("shows the notice if the page doesn't load in time", () => {
    const app = createApp("ytm-app");
    const page = loadContentScript(LET_THROUGH, {
      app,
      storage: reloadedTab("abc123"),
    });
    page.domReady();
    page.fireWindow("state-navigateend", { href: "/shorts/abc123" });
    expect(page.waiting).toEqual([10000]);
    page.runTimers(10000);
    expect(opened(page)).toEqual([]);
    expect(page.notice).not.toBeNull();
  });

  test("doesn't show the notice when the normal player opens", () => {
    const { page } = landed();
    page.fireWindow("state-navigatestart", { href: "/watch?v=abc123" });
    page.setUrl("/watch?v=abc123");
    page.fireWindow("state-navigateend", { href: "/watch?v=abc123" });
    expect(page.waiting).toEqual([]);
    page.runTimers();
    expect(page.notice).toBeNull();
  });

  test("shows the notice if YouTube keeps the Short on the Shorts player", () => {
    const { page } = landed();
    expect(page.waiting).toEqual([8000]);
    page.runTimers(8000);
    expect(page.notice).not.toBeNull();
  });

  test("opens later Shorts in the tab once YouTube's navigation finishes", () => {
    const { page } = landed();
    page.setUrl("/watch?v=abc123");
    page.fireWindow("state-navigateend", { href: "/watch?v=abc123" });

    page.fireWindow("state-navigatestart", { href: "/shorts/xyz789" });
    expect(opened(page)).toEqual(["abc123"]);
    page.setUrl("/shorts/xyz789");
    page.fireWindow("state-navigateend", { href: "/shorts/xyz789" });
    expect(opened(page)).toEqual(["abc123", "xyz789"]);
    expect(page.replaced).toEqual([]);
  });

  test("stops checking when the user goes somewhere else first", () => {
    const { page } = landed();
    page.fireWindow("state-navigatestart", { href: "/watch?v=other11" });
    page.setUrl("/watch?v=other11");
    page.fireWindow("state-navigateend", { href: "/watch?v=other11" });
    expect(page.waiting).toEqual([]);
    expect(page.notice).toBeNull();
  });

  test("leaves a Short reached with the back button on the Shorts player", () => {
    const { page } = landed();
    page.setUrl("/watch?v=abc123");
    page.fireWindow("state-navigateend", { href: "/watch?v=abc123" });

    page.popstate("/shorts/abc123");
    page.fireWindow("state-navigatestart", { href: "/shorts/abc123" });
    page.mutate();
    page.fireWindow("state-navigateend", { href: "/shorts/abc123" });
    page.mutate();
    expect(opened(page)).toEqual(["abc123"]);
    expect(page.replaced).toEqual([]);
    expect(page.notice).toBeNull();

    // A Short opened afterwards is handled again.
    page.fireWindow("state-navigatestart", { href: "/shorts/xyz789" });
    page.fireWindow("state-navigateend", { href: "/shorts/xyz789" });
    expect(opened(page)).toEqual(["abc123", "xyz789"]);
  });

  test("copies the event detail into the page in Firefox", () => {
    const clones = [];
    const { page } = landed({
      cloneInto: (obj, scope) => {
        clones.push({ obj, scope });
        return { cloned: obj };
      },
    });
    expect(clones).toHaveLength(1);
    expect(clones[0].scope).toBe(vm.runInContext("window", page.context));
    expect(clones[0].obj.href).toBe("/watch?v=abc123");
    expect(page.windowEvents[0].detail).toEqual({ cloned: clones[0].obj });
  });

  test("isn't used in tabs where the normal player works", () => {
    const app = createApp("ytm-app");
    const page = loadContentScript("https://m.youtube.com/shorts/abc123", {
      app,
    });
    page.domReady();
    page.load();
    // m.youtube.com's navigation event redirects as early as yt-navigate-start.
    page.fireWindow("state-navigatestart", { href: "/shorts/xyz789" });
    expect(page.windowEvents).toEqual([]);
    expect(page.replaced).toEqual([
      "https://m.youtube.com/watch?v=abc123",
      "https://m.youtube.com/watch?v=xyz789",
    ]);
  });

  test("ignores a state-navigatestart whose detail can't be read", () => {
    const { page } = landed();
    page.fireWindow("state-navigatestart", null);
    expect(page.waiting).toEqual([8000]);
    expect(page.replaced).toEqual([]);
  });
});

describe("automatic reload after a failed in-page navigation", () => {
  const LET_THROUGH = "https://www.youtube.com/shorts/abc123?ysnp_fallback=1";
  const opened = (app) =>
    app.dispatched
      .filter((e) => e.type === "yt-navigate")
      .map((e) => e.detail.endpoint.watchEndpoint.videoId);

  // The first page background.js let through in a tab, after YouTube's app has
  // started. Its in-page navigation is already running.
  function firstTry(storage = createStorage(), href = LET_THROUGH) {
    const app = createApp();
    const page = loadContentScript(href, { app, storage });
    page.domReady();
    page.fire("yt-navigate-finish");
    return { app, page, storage };
  }

  test("reloads the Short instead of showing the notice", () => {
    const { page } = firstTry();
    page.runTimers(8000);
    expect(page.replaced).toEqual([LET_THROUGH]);
    expect(page.notice).toBeNull();
  });

  test("shows the notice if the reloaded page fails too", () => {
    const first = firstTry();
    first.page.runTimers(8000);
    const { page } = firstTry(first.storage);
    page.runTimers(8000);
    expect(page.replaced).toEqual([]);
    expect(page.notice).not.toBeNull();
  });

  test("opens the Short in the normal player from the reloaded page", () => {
    const first = firstTry();
    first.page.runTimers(8000);
    const { app, page } = firstTry(first.storage);
    expect(opened(app)).toEqual(["abc123"]);
    page.setUrl("/watch?v=abc123");
    page.fire("yt-navigate-finish");
    page.runTimers();
    expect(page.replaced).toEqual([]);
    expect(page.notice).toBeNull();
  });

  test("reloads if YouTube's app never starts", () => {
    const app = createApp();
    const page = loadContentScript(LET_THROUGH, { app });
    page.domReady();
    page.runTimers(10000);
    expect(app.dispatched).toEqual([]);
    expect(page.replaced).toEqual([LET_THROUGH]);
    expect(page.notice).toBeNull();
  });

  test("reloads if YouTube sends the Short back right after it opened", () => {
    const { page } = firstTry();
    page.setUrl("/watch?v=abc123");
    page.fire("yt-navigate-finish");
    page.tick(3000);
    page.fire("yt-navigate-start", { url: "/shorts/abc123" });
    page.setUrl("/shorts/abc123");
    page.fire("yt-navigate-finish");
    expect(page.replaced).toEqual([LET_THROUGH]);
    expect(page.notice).toBeNull();
  });

  test("reloads on m.youtube.com too", () => {
    const app = createApp("ytm-app");
    const href = "https://m.youtube.com/shorts/abc123?ysnp_fallback=1";
    const page = loadContentScript(href, { app, readyState: "complete" });
    page.fireWindow("state-navigateend", { href: "/shorts/abc123" });
    page.runTimers(8000);
    expect(page.replaced).toEqual([href]);
    expect(page.notice).toBeNull();
  });

  test("doesn't keep the page's other query parameters", () => {
    const { page } = firstTry(
      createStorage(),
      "https://www.youtube.com/shorts/abc123?feature=share&ysnp_fallback=1"
    );
    page.runTimers(8000);
    expect(page.replaced).toEqual([LET_THROUGH]);
  });

  test("doesn't reload without <ytd-app> or <ytm-app>", () => {
    const page = loadContentScript(LET_THROUGH, { readyState: "complete" });
    expect(page.replaced).toEqual([]);
    expect(page.notice).not.toBeNull();
  });

  test("reloads each Short once", () => {
    const first = firstTry();
    first.page.runTimers(8000);
    const { page, storage } = firstTry(first.storage);
    page.setUrl("/watch?v=abc123");
    page.fire("yt-navigate-finish");

    // Another Short in the tab fails.
    page.fire("yt-navigate-start", { url: "/shorts/xyz789" });
    page.setUrl("/shorts/xyz789");
    page.fire("yt-navigate-finish");
    page.runTimers(8000);
    expect(page.replaced).toEqual([
      "https://www.youtube.com/shorts/xyz789?ysnp_fallback=1",
    ]);

    // And the first one, in a later page of the tab, doesn't reload again.
    const later = firstTry(storage);
    later.page.runTimers(8000);
    expect(later.page.replaced).toEqual([]);
    expect(later.page.notice).not.toBeNull();
  });

  test("doesn't reload when storage is blocked", () => {
    const blocked = {
      getItem() {
        throw new Error("blocked");
      },
      setItem() {
        throw new Error("blocked");
      },
    };
    const { page } = firstTry(blocked);
    page.runTimers(8000);
    expect(page.replaced).toEqual([]);
    expect(page.notice).not.toBeNull();
  });

  test("ignores a damaged list of reloaded Shorts", () => {
    const storage = createStorage();
    storage.setItem("youtubeShortsNormalPlayer:reloaded", "{not json");
    const { page } = firstTry(storage);
    page.runTimers(8000);
    expect(page.replaced).toEqual([LET_THROUGH]);
  });

  test("remembers only the last 50 reloaded Shorts", () => {
    const storage = createStorage();
    const others = Array.from({ length: 50 }, (_, i) => `other${i}`);
    storage.setItem(
      "youtubeShortsNormalPlayer:reloaded",
      JSON.stringify(others)
    );
    firstTry(storage).page.runTimers(8000);
    const ids = JSON.parse(
      storage.getItem("youtubeShortsNormalPlayer:reloaded")
    );
    expect(ids).toHaveLength(50);
    expect(ids[0]).toBe("other1");
    expect(ids.at(-1)).toBe("abc123");
  });
});

describe("in-page navigation in a tab opened in the background", () => {
  const LET_THROUGH = "https://www.youtube.com/shorts/abc123?ysnp_fallback=1";
  const opened = (app) =>
    app.dispatched
      .filter((e) => e.type === "yt-navigate")
      .map((e) => e.detail.endpoint.watchEndpoint.videoId);

  // The first page background.js let through in a tab that isn't showing. Firefox
  // doesn't start YouTube's app there until the user switches to the tab.
  function backgroundTab(href = LET_THROUGH, app = createApp()) {
    const page = loadContentScript(href, { app, visibilityState: "hidden" });
    page.domReady();
    return { app, page };
  }

  test("doesn't count the wait for YouTube's app while the tab is hidden", () => {
    const { app, page } = backgroundTab();
    expect(page.waiting).toEqual([]);
    page.runTimers();
    expect(page.replaced).toEqual([]);
    expect(page.notice).toBeNull();

    page.setVisibility("visible");
    expect(page.waiting).toEqual([10000]);
    page.fire("yt-navigate-finish");
    expect(opened(app)).toEqual(["abc123"]);
    page.setUrl("/watch?v=abc123");
    page.fire("yt-navigate-finish");
    expect(page.waiting).toEqual([]);
    expect(page.replaced).toEqual([]);
    expect(page.notice).toBeNull();
  });

  test("reloads only once the tab has been showing for the whole wait", () => {
    const { page } = backgroundTab();
    page.setVisibility("visible");
    page.runTimers(10000);
    expect(page.replaced).toEqual([LET_THROUGH]);
  });

  test("starts the wait over when the user comes back to the tab", () => {
    const app = createApp();
    const page = loadContentScript(LET_THROUGH, { app });
    page.domReady();
    expect(page.waiting).toEqual([10000]);
    page.setVisibility("hidden");
    expect(page.waiting).toEqual([]);
    page.setVisibility("visible");
    expect(page.waiting).toEqual([10000]);
    page.setVisibility("visible");
    expect(page.waiting).toEqual([10000]);
  });

  test("doesn't count the check while the tab is hidden", () => {
    const app = createApp();
    const page = loadContentScript(LET_THROUGH, { app });
    page.domReady();
    page.fire("yt-navigate-finish");
    expect(opened(app)).toEqual(["abc123"]);
    expect(page.waiting).toEqual([8000]);
    page.setVisibility("hidden");
    page.runTimers();
    expect(page.replaced).toEqual([]);
    expect(page.notice).toBeNull();

    page.setVisibility("visible");
    expect(page.waiting).toEqual([8000]);
    page.setUrl("/watch?v=abc123");
    page.fire("yt-navigate-finish");
    expect(page.waiting).toEqual([]);
    expect(page.notice).toBeNull();
  });

  test("opens the Short while the tab is hidden if YouTube's app has started", () => {
    const { app, page } = backgroundTab();
    page.fire("yt-navigate-finish");
    expect(opened(app)).toEqual(["abc123"]);
    page.setUrl("/watch?v=abc123");
    page.fire("yt-navigate-finish");
    page.setVisibility("visible");
    expect(page.waiting).toEqual([]);
    expect(page.notice).toBeNull();
  });

  test("forgets a wait that YouTube's navigation elsewhere dropped", () => {
    const { page } = backgroundTab();
    page.fire("yt-navigate-start", { url: "/watch?v=other1" });
    page.setVisibility("visible");
    expect(page.waiting).toEqual([]);
  });

  test("works the same on m.youtube.com", () => {
    const app = createApp("ytm-app");
    const { page } = backgroundTab(
      "https://m.youtube.com/shorts/abc123?ysnp_fallback=1",
      app
    );
    page.fireWindow("state-navigateend");
    expect(page.waiting).toEqual([]);
    page.runTimers();
    expect(page.replaced).toEqual([]);

    page.setVisibility("visible");
    expect(page.waiting).toEqual([10000]);
    page.load();
    expect(page.windowEvents.map((e) => e.type)).toEqual(["navigate"]);
    expect(page.waiting).toEqual([8000]);
  });
});

describe("what the report form says about the failure", () => {
  const LET_THROUGH = "https://www.youtube.com/shorts/abc123?ysnp_fallback=1";
  // The details field of the notice's report link, one line per item.
  const details = (page) =>
    new URL(noticeParts(page.notice).links[0].href).searchParams
      .get("details")
      .split("\n");

  // A page with YouTube's app that background.js let through. With
  // reloadedTab's storage it's the page after the reload, so a failure shows the
  // notice.
  function shortsPage(storage, { started = true, visibilityState } = {}) {
    const app = createApp();
    const page = loadContentScript(LET_THROUGH, {
      app,
      storage,
      visibilityState,
    });
    page.domReady();
    if (started) page.fire("yt-navigate-finish");
    return { app, page };
  }

  test("says YouTube's page didn't finish starting", () => {
    const { page } = shortsPage(reloadedTab("abc123"), { started: false });
    page.runTimers(10000);
    expect(details(page)).toEqual([
      "Failed: YouTube's page didn't finish starting within 10 seconds",
      "Reloaded first: yes",
      "Waited in a background tab: no",
    ]);
  });

  test("says YouTube didn't start opening the normal player", () => {
    const { page } = shortsPage(reloadedTab("abc123"));
    page.runTimers(8000);
    expect(details(page)[0]).toBe(
      "Failed: YouTube didn't start opening the normal player within 8 seconds"
    );
  });

  test("says YouTube started opening the normal player but didn't get there", () => {
    const { page } = shortsPage(reloadedTab("abc123"));
    page.fire("yt-navigate-start", { url: "/watch?v=abc123" });
    page.runTimers(8000);
    expect(page.notice).toBeNull();
    page.fire("yt-navigate-finish");
    expect(details(page)[0]).toBe(
      "Failed: YouTube started opening the normal player but ended up somewhere else"
    );
  });

  test("says YouTube sent the Short back", () => {
    const { page } = shortsPage(reloadedTab("abc123"));
    page.setUrl("/watch?v=abc123");
    page.fire("yt-navigate-finish");
    page.tick(3000);
    page.fire("yt-navigate-start", { url: "/shorts/abc123" });
    expect(details(page)[0]).toBe(
      "Failed: YouTube sent the Short back to the Shorts player right after it opened in the normal player"
    );
  });

  test("says it didn't reload when sessionStorage is blocked", () => {
    const blocked = {
      getItem: () => {
        throw new Error("blocked");
      },
      setItem: () => {
        throw new Error("blocked");
      },
    };
    const { page } = shortsPage(blocked);
    page.runTimers(8000);
    expect(page.replaced).toEqual([]);
    expect(details(page)[1]).toBe("Reloaded first: no");
  });

  test("says the tab was in the background before the reload", () => {
    const storage = createStorage();
    const first = shortsPage(storage, {
      started: false,
      visibilityState: "hidden",
    });
    first.page.setVisibility("visible");
    first.page.runTimers(10000);
    expect(first.page.replaced).toEqual([LET_THROUGH]);

    const { page } = shortsPage(storage);
    page.runTimers(8000);
    expect(details(page)).toEqual([
      "Failed: YouTube didn't start opening the normal player within 8 seconds",
      "Reloaded first: yes",
      "Waited in a background tab: yes",
    ]);
  });

  test("says the tab was hidden while YouTube was opening the normal player", () => {
    const { page } = shortsPage(reloadedTab("abc123"));
    page.setVisibility("hidden");
    page.setVisibility("visible");
    page.runTimers(8000);
    expect(details(page)[2]).toBe("Waited in a background tab: yes");
  });

  test("doesn't count a background tab that was waiting for another Short", () => {
    const storage = reloadedTab("abc123");
    storage.setItem("youtubeShortsNormalPlayer:hiddenWait", "other1");
    const { page } = shortsPage(storage);
    page.runTimers(8000);
    expect(details(page)[2]).toBe("Waited in a background tab: no");
  });

  test("doesn't count hiding the tab when nothing was waiting", () => {
    const { page } = shortsPage(reloadedTab("abc123"), { started: false });
    page.fire("yt-navigate-start", { url: "/watch?v=other1" });
    page.setVisibility("hidden");
    page.setVisibility("visible");
    expect(page.waiting).toEqual([]);
    expect(
      page.context.sessionStorage.getItem(
        "youtubeShortsNormalPlayer:hiddenWait"
      )
    ).toBeNull();
  });
});

describe("fallback notice", () => {
  const LET_THROUGH = "https://www.youtube.com/shorts/abc123?ysnp_fallback=1";

  test("waits for the page to load", () => {
    const page = loadContentScript(LET_THROUGH);
    expect(page.notice).toBeNull();
    page.domReady();
    expect(page.notice).toBeNull();
    page.load();
    expect(page.notice).not.toBeNull();
  });

  test("shows right away if the page is already parsed", () => {
    const page = loadContentScript(LET_THROUGH, { readyState: "complete" });
    expect(page.notice).not.toBeNull();
  });

  test("says what happened and asks for a report", () => {
    const page = loadContentScript(LET_THROUGH, { readyState: "complete" });
    const { text, links } = noticeParts(page.notice);
    expect(text).toContain("YouTube Shorts Normal Player");
    expect(text).toContain(
      "keeps sending this Short back to the Shorts player"
    );
    // YouTube does it to some signed-out browsers too, so the notice can't
    // blame the signed-in account.
    expect(text).toContain("some browsers when signed out");
    expect(text).not.toContain("account you're signed in with");
    expect(text).toContain("Please report it");
    expect(links.map((a) => a.textContent)).toEqual([
      "Report it",
      "Learn more",
    ]);
    expect(links[1].href).toBe(
      "https://github.com/j127/youtube_shorts_normal_player#when-youtube-wont-allow-the-normal-player"
    );
    for (const link of links) {
      expect(link.target).toBe("_blank");
      expect(link.rel).toBe("noopener");
    }
  });

  test("fills in the report form", () => {
    const page = loadContentScript(
      "https://m.youtube.com/shorts/abc123?si=share-id&ysnp_fallback=1",
      { readyState: "complete" }
    );
    const url = new URL(noticeParts(page.notice).links[0].href);
    expect(url.origin + url.pathname).toBe(
      "https://github.com/j127/youtube_shorts_normal_player/issues/new"
    );
    expect(Object.fromEntries(url.searchParams)).toEqual({
      template: "shorts-player-notice.yaml",
      // No share ID or other query parameters.
      link: "https://m.youtube.com/shorts/abc123",
      versions: "Extension 1.6.2, Firefox 159 on Windows",
      // This page has no <ytm-app>, so there was nothing to reload or wait for.
      details: [
        "Failed: The page had no YouTube app to open the normal player with",
        "Reloaded first: no",
        "Waited in a background tab: no",
      ].join("\n"),
    });
  });

  test("still links to the form without the extension API or a user agent", () => {
    const page = loadContentScript(LET_THROUGH, {
      readyState: "complete",
      userAgent: "",
      extensionApi: null,
    });
    const url = new URL(noticeParts(page.notice).links[0].href);
    expect(url.searchParams.get("versions")).toBe(
      "Extension unknown, Unknown browser"
    );
  });

  test("the report form exists and has the fields the link fills in", () => {
    const page = loadContentScript(LET_THROUGH, { readyState: "complete" });
    const url = new URL(noticeParts(page.notice).links[0].href);
    const template = readFileSync(
      join(
        import.meta.dir,
        "../.github/ISSUE_TEMPLATE",
        url.searchParams.get("template")
      ),
      "utf8"
    );
    for (const field of url.searchParams.keys()) {
      if (field !== "template") expect(template).toContain(`id: ${field}\n`);
    }
    // Reports are counted by this label.
    expect(template).toContain('labels: ["youtube-bounce"]');
    // A Short opened in a new tab can fail where one opened in the same tab works
    // (issue #105), so the form asks.
    expect(template).toContain("id: opened\n");
  });

  test("the report form warns against running scripts from comments", () => {
    // Someone posted malware disguised as a fix in issue #107.
    const template = readFileSync(
      join(
        import.meta.dir,
        "../.github/ISSUE_TEMPLATE/shorts-player-notice.yaml"
      ),
      "utf8"
    );
    expect(template).toContain(
      "Never run a command or script that someone posts in a comment"
    );
  });

  test("is announced to screen readers and keeps YouTube's styles out", () => {
    const page = loadContentScript(LET_THROUGH, { readyState: "complete" });
    expect(page.notice.shadowRoot).toBeDefined();
    const box = descendants(page.notice).find(
      (el) => el.getAttribute("role") === "status"
    );
    expect(box).toBeDefined();
    expect(noticeParts(page.notice).button.getAttribute("aria-label")).toBe(
      "Close"
    );
  });

  test("closes with its button", () => {
    const page = loadContentScript(LET_THROUGH, { readyState: "complete" });
    noticeParts(page.notice).button.listeners.click();
    expect(page.notice).toBeNull();
  });

  test("closes itself after 30 seconds", () => {
    const page = loadContentScript(LET_THROUGH, { readyState: "complete" });
    expect(page.timers.map((t) => t.ms)).toEqual([30000]);
    page.timers[0].fn();
    expect(page.notice).toBeNull();
  });

  test("shows once per tab", () => {
    const storage = createStorage();
    const first = loadContentScript(LET_THROUGH, {
      storage,
      readyState: "complete",
    });
    first.setUrl("/shorts/xyz789");
    first.mutate();
    expect(first.context.document.body.children).toEqual([first.notice]);

    const second = loadContentScript(
      "https://www.youtube.com/shorts/def456?ysnp_fallback=1",
      { storage, readyState: "complete" }
    );
    expect(second.notice).toBeNull();
  });

  test("isn't shown when the normal player works", () => {
    const page = loadContentScript("https://www.youtube.com/shorts/abc123", {
      readyState: "complete",
    });
    page.fire("yt-navigate-start", { url: "/shorts/xyz789" });
    expect(page.notice).toBeNull();
  });
});

describe("describeBrowser", () => {
  const { context } = loadContentScript(HOME);

  test.each([
    [
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:159.0) Gecko/20100101 Firefox/159.0",
      "Firefox 159 on Windows",
    ],
    [
      "Mozilla/5.0 (Android 14; Mobile; rv:142.0) Gecko/142.0 Firefox/142.0",
      "Firefox 142 on Android",
    ],
    [
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36",
      "Chrome 141 on macOS",
    ],
    [
      "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Mobile Safari/537.36",
      "Chrome 141 on Android",
    ],
    [
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36 Edg/141.0.0.0",
      "Edge 141 on Windows",
    ],
    [
      "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36 OPR/125.0.0.0",
      "Opera 125 on Linux",
    ],
    [
      "Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36",
      "Chrome 141 on ChromeOS",
    ],
    ["Something/1.0", "Unknown browser"],
    [undefined, "Unknown browser"],
  ])("%p -> %p", (userAgent, expected) => {
    expect(context.describeBrowser(userAgent)).toBe(expected);
  });
});

// Let pending promise callbacks run.
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

// An extension API with storage.local holding the on/off switch, and its
// onChanged event. value is the stored setting; undefined stores nothing.
function createSwitch(value) {
  let stored = value === undefined ? {} : { enabled: value };
  const listeners = [];
  let gate = null;
  let fail = false;
  const api = {
    runtime: { getManifest: () => ({ version: "1.7.0" }) },
    storage: {
      local: {
        // Answers with what was stored when it was called.
        get: async () => {
          const items = { ...stored };
          if (gate) await gate.promise;
          if (fail) throw new Error("storage is broken");
          return items;
        },
      },
      onChanged: { addListener: (fn) => listeners.push(fn) },
    },
  };
  const event = (changes, area = "local") => {
    for (const fn of listeners) fn(changes, area);
  };
  return {
    api,
    event,
    // The user flips the switch: storage changes, and every tab hears of it.
    set: (next) => {
      const oldValue = stored.enabled;
      stored = { enabled: next };
      event({ enabled: { oldValue, newValue: next } });
    },
    // Storage changes without telling the page, like for a page that was in the
    // back/forward cache.
    store: (next) => (stored = { enabled: next }),
    // Make reads wait until release().
    hold: () => (gate = Promise.withResolvers()),
    release: () => gate.resolve(),
    failReads: () => (fail = true),
  };
}

describe("the on/off switch", () => {
  const SHORT = "https://www.youtube.com/shorts/abc123";
  const WATCH = "https://www.youtube.com/watch?v=abc123";
  const FALLBACK = `${SHORT}?ysnp_fallback=1`;

  test("waits for the switch before redirecting a Short", async () => {
    const sw = createSwitch();
    sw.hold();
    const page = loadContentScript(SHORT, { extensionApi: sw.api });
    page.mutate();
    expect(page.replaced).toEqual([]);
    sw.release();
    await settle();
    expect(page.replaced).toEqual([WATCH]);
  });

  test("counts as on if it can't be read", async () => {
    const sw = createSwitch(false);
    sw.failReads();
    const page = loadContentScript(SHORT, { extensionApi: sw.api });
    await settle();
    expect(page.replaced).toEqual([WATCH]);
  });

  test("while it's off, Shorts stay in the Shorts player", async () => {
    const sw = createSwitch(false);
    const page = loadContentScript(SHORT, { extensionApi: sw.api });
    await settle();
    page.mutate();
    page.fire("yt-navigate-start", { url: "/shorts/def456" });
    page.fireWindow("state-navigatestart", { href: "/shorts/def456" });
    expect(page.replaced).toEqual([]);
  });

  test("while it's off, links aren't rewritten", async () => {
    const onPage = anchor("/shorts/abc123");
    const added = anchor("/shorts/def456");
    const sw = createSwitch(false);
    const page = loadContentScript(HOME, {
      extensionApi: sw.api,
      links: [onPage],
    });
    await settle();
    page.mutate([
      { type: "childList", addedNodes: [added] },
      { type: "attributes", target: onPage },
    ]);
    expect(onPage.getAttribute("href")).toBe("/shorts/abc123");
    expect(added.getAttribute("href")).toBe("/shorts/def456");
  });

  test("while it's off, a Short that YouTube bounced is left alone", async () => {
    const app = createApp();
    const sw = createSwitch(false);
    const page = loadContentScript(FALLBACK, {
      extensionApi: sw.api,
      app,
      readyState: "complete",
    });
    await settle();
    page.fire("yt-navigate-finish");
    expect(page.href).toBe(FALLBACK);
    expect(app.dispatched).toEqual([]);
  });

  test("turning it on opens the Short in the normal player", async () => {
    const link = anchor("/shorts/def456");
    const sw = createSwitch(false);
    const page = loadContentScript(SHORT, {
      extensionApi: sw.api,
      links: [link],
    });
    await settle();
    sw.set(true);
    expect(page.replaced).toEqual([WATCH]);
    expect(link.getAttribute("href")).toBe("/watch?v=def456");
  });

  test("turning it on in a hidden tab waits until the tab shows", async () => {
    const sw = createSwitch(false);
    const page = loadContentScript(SHORT, {
      extensionApi: sw.api,
      visibilityState: "hidden",
    });
    await settle();
    sw.set(true);
    page.mutate();
    page.fire("yt-navigate-start", { url: "/shorts/abc123" });
    expect(page.replaced).toEqual([]);
    page.setVisibility("visible");
    expect(page.replaced).toEqual([WATCH]);
  });

  test("turning it off in a hidden tab before it shows cancels that", async () => {
    const sw = createSwitch(false);
    const page = loadContentScript(SHORT, {
      extensionApi: sw.api,
      visibilityState: "hidden",
    });
    await settle();
    sw.set(true);
    sw.set(false);
    page.setVisibility("visible");
    expect(page.replaced).toEqual([]);
  });

  test("a tab opened in the background still redirects when it loads", async () => {
    const sw = createSwitch(true);
    const page = loadContentScript(SHORT, {
      extensionApi: sw.api,
      visibilityState: "hidden",
    });
    await settle();
    expect(page.replaced).toEqual([WATCH]);
  });

  test("turning it on again opens the same Short again", async () => {
    const sw = createSwitch(true);
    const page = loadContentScript(SHORT, { extensionApi: sw.api });
    await settle();
    expect(page.replaced).toEqual([WATCH]);
    page.tick(60000);
    sw.set(false);
    sw.set(true);
    expect(page.replaced).toEqual([WATCH, WATCH]);
  });

  test("turning it off puts back the links it rewrote", async () => {
    const relative = anchor("/shorts/abc123");
    const absolute = anchor("https://www.youtube.com/shorts/def456?si=x");
    const reused = anchor("/shorts/ghi789");
    const sw = createSwitch(true);
    const page = loadContentScript(HOME, {
      extensionApi: sw.api,
      links: [relative, absolute, reused],
    });
    await settle();
    expect(relative.getAttribute("href")).toBe("/watch?v=abc123");
    expect(absolute.getAttribute("href")).toBe(
      "https://www.youtube.com/watch?si=x&v=def456"
    );
    // YouTube reuses anchors for other videos.
    reused.setAttribute("href", "/watch?v=other");

    sw.set(false);
    expect(relative.getAttribute("href")).toBe("/shorts/abc123");
    expect(absolute.getAttribute("href")).toBe(
      "https://www.youtube.com/shorts/def456?si=x"
    );
    expect(reused.getAttribute("href")).toBe("/watch?v=other");

    sw.set(true);
    expect(relative.getAttribute("href")).toBe("/watch?v=abc123");
    expect(page.replaced).toEqual([]);
  });

  test("turning it off drops a waiting in-page navigation", async () => {
    const app = createApp();
    const sw = createSwitch(true);
    const page = loadContentScript(FALLBACK, {
      extensionApi: sw.api,
      app,
      readyState: "complete",
    });
    await settle();
    expect(page.waiting).toEqual([10000]);
    sw.set(false);
    expect(page.waiting).toEqual([]);
    page.fire("yt-navigate-finish");
    expect(app.dispatched).toEqual([]);
    expect(page.notice).toBeNull();
  });

  test("turning it off stops checking a running in-page navigation", async () => {
    const app = createApp();
    const sw = createSwitch(true);
    const page = loadContentScript(FALLBACK, {
      extensionApi: sw.api,
      app,
      readyState: "complete",
    });
    await settle();
    page.fire("yt-navigate-finish");
    expect(app.dispatched).toHaveLength(1);
    expect(page.waiting).toEqual([8000]);
    sw.set(false);
    expect(page.waiting).toEqual([]);
    page.runTimers();
    expect(page.replaced).toEqual([]);
    expect(page.notice).toBeNull();
  });

  test("a change that arrives while it's read wins", async () => {
    const sw = createSwitch(true);
    sw.hold();
    const page = loadContentScript(SHORT, { extensionApi: sw.api });
    sw.set(false);
    sw.release();
    await settle();
    expect(page.replaced).toEqual([]);
  });

  test("ignores other settings", async () => {
    const sw = createSwitch(false);
    const page = loadContentScript(SHORT, { extensionApi: sw.api });
    await settle();
    sw.event({ other: { newValue: true } });
    sw.event({ enabled: { newValue: true } }, "sync");
    expect(page.replaced).toEqual([]);
  });

  test("a page from the back/forward cache reads it again", async () => {
    const sw = createSwitch(true);
    const page = loadContentScript(SHORT, { extensionApi: sw.api });
    await settle();
    expect(page.replaced).toHaveLength(1);
    page.tick(60000);

    sw.store(false);
    page.pageshow(true);
    await settle();
    expect(page.replaced).toHaveLength(1);

    sw.store(true);
    page.pageshow(true);
    await settle();
    expect(page.replaced).toEqual([WATCH, WATCH]);
  });
});
