/**
 * Extract the YouTube video ID from a Shorts path.
 * @param {string} pathname - The path part of a URL (e.g., "/shorts/VIDEO_ID")
 * @returns {string|null} The video ID, or null if this is not a Shorts video URL.
 */
function getShortsVideoId(pathname) {
  if (!pathname || !pathname.startsWith("/shorts/")) return null;

  // /shorts/VIDEO_ID -> split by "/" and take index 2.
  // Use /[?#]/ to cut off any query params or fragments.
  const videoId = pathname.split("/")[2]?.split(/[?#]/)[0];
  return videoId || null;
}

/**
 * @param {string} hostname - A URL's hostname.
 * @returns {boolean} True for youtube.com and its subdomains (www., m., ...).
 */
function isYouTubeHost(hostname) {
  return hostname === "youtube.com" || hostname.endsWith(".youtube.com");
}

/**
 * Convert a Shorts URL into the normal-player URL for the same video.
 * @param {string} href - An absolute or relative URL (e.g., "/shorts/VIDEO_ID")
 * @returns {URL|null} The /watch?v=VIDEO_ID URL, or null if href is not a YouTube Shorts video.
 */
function toWatchUrl(href) {
  let url;
  try {
    // Resolve against the origin so relative and absolute hrefs both work.
    url = new URL(href, window.location.origin);
  } catch {
    return null;
  }

  // Only rewrite YouTube links; an external link on a YouTube page (e.g. in a
  // video description) can also have a "/shorts/" path.
  if (!isYouTubeHost(url.hostname)) return null;

  const videoId = getShortsVideoId(url.pathname);
  // Leaves "/shorts" (the feed) and "/@channel/shorts" (channel tab) untouched.
  if (!videoId) return null;

  // Preserve any existing query parameters and just change the path and video ID.
  url.pathname = "/watch";
  url.searchParams.set("v", videoId);
  return url;
}

// Redirect loop guard. Every /shorts/ URL gets redirected, so if YouTube ever sent
// /watch back to /shorts (it did for some accounts in 2023) the page would reload
// forever. Allow at most LOOP_MAX_REDIRECTS redirects of the same video, each within
// LOOP_WINDOW_MS of the previous one. The record lives in sessionStorage because
// every redirect loads a new page.
const LOOP_KEY = "youtubeShortsNormalPlayer:lastRedirect";
const LOOP_MAX_REDIRECTS = 2;
const LOOP_WINDOW_MS = 10000;

/**
 * Record a redirect of videoId, unless it would continue a redirect loop.
 * @param {string} videoId - The video about to be redirected to.
 * @param {number} [now] - The current time in milliseconds (for tests).
 * @returns {boolean} True if the redirect should be skipped.
 */
function isRedirectLoop(videoId, now = Date.now()) {
  let last = null;
  try {
    last = JSON.parse(window.sessionStorage.getItem(LOOP_KEY));
  } catch {
    // Storage is blocked or the record is corrupt: treat it as no history.
  }

  const isRepeat = last?.id === videoId && now - last.ts < LOOP_WINDOW_MS;
  const count = isRepeat ? (Number(last.count) || 0) + 1 : 1;
  if (count > LOOP_MAX_REDIRECTS) return true;

  try {
    window.sessionStorage.setItem(
      LOOP_KEY,
      JSON.stringify({ id: videoId, count, ts: now })
    );
  } catch {
    // Without storage there's no loop protection, but redirects still work.
  }
  return false;
}

// Shorts player fallback. For some signed-in accounts YouTube sends /watch back to
// /shorts/ on its server (issue #27). Since December 2026 it does this to some
// signed-out visitors too, decided per visitor cookie (issue #54), so the notice
// doesn't say it's the account. background.js catches that and lets the Short
// load with FALLBACK_PARAM added, and the loop guard above catches a bounce that
// happens inside the page. Either way the tab is marked, so later Shorts in it open
// in the Shorts player without a reload, and a notice says why. The mark lasts for
// the tab's session: a new tab tries the normal player again.
// Now a marked tab's Shorts first get an in-page navigation to the normal player
// (see "In-page navigation" below), so the Shorts player and the notice are only
// what's left when YouTube refuses that too.
// Must match FALLBACK_PARAM in background.js and the allow rule in rules.json.
const FALLBACK_PARAM = "ysnp_fallback";
const FALLBACK_KEY = "youtubeShortsNormalPlayer:fallback";
const NOTICE_KEY = "youtubeShortsNormalPlayer:noticeShown";
const NOTICE_ID = "youtube-shorts-normal-player-notice";
// Long enough to read it and decide whether to report it.
const NOTICE_TIMEOUT_MS = 30000;
const HELP_URL =
  "https://github.com/j127/youtube_shorts_normal_player#when-youtube-wont-allow-the-normal-player";
// The owner wants every affected user to report it, to see how widespread it is.
// The issue form's labels count the reports. Its `link`, `versions`, and `details`
// field ids must match the query parameters set in reportUrl().
const REPORT_URL =
  "https://github.com/j127/youtube_shorts_normal_player/issues/new";
const REPORT_TEMPLATE = "shorts-player-notice.yaml";

// In-memory copies, for when sessionStorage is blocked.
let fallbackActive = false;
let noticeShown = false;

/**
 * @param {string} key - A sessionStorage key.
 * @returns {string|null} The stored value, or null if missing or storage is blocked.
 */
function readSession(key) {
  try {
    return window.sessionStorage.getItem(key);
  } catch {
    return null;
  }
}

/**
 * @param {string} key - A sessionStorage key.
 * @param {string} value - The value to store. Ignored if storage is blocked.
 */
function writeSession(key, value) {
  try {
    window.sessionStorage.setItem(key, value);
  } catch {
    // The in-memory copy still covers this page.
  }
}

/**
 * @returns {boolean} True if YouTube refused the normal player earlier in this tab.
 */
function isFallbackActive() {
  return fallbackActive || readSession(FALLBACK_KEY) === "1";
}

/**
 * Remember that YouTube refuses the normal player in this tab. The notice comes
 * later, if the in-page navigation fails too.
 */
function markFallback() {
  fallbackActive = true;
  writeSession(FALLBACK_KEY, "1");
}

/**
 * Remove FALLBACK_PARAM from the address bar, so a copied link doesn't carry it.
 * @returns {boolean} True if the page is a Short that background.js let through.
 */
function takeFallbackParam() {
  const url = new URL(window.location.href);
  if (
    !getShortsVideoId(url.pathname) ||
    !url.searchParams.has(FALLBACK_PARAM)
  ) {
    return false;
  }
  url.searchParams.delete(FALLBACK_PARAM);
  try {
    // A page that was just redirected here has no history state yet.
    window.history.replaceState(null, "", url.href);
  } catch {
    // The parameter stays in the address bar, which is harmless.
  }
  return true;
}

/**
 * Show the notice once per tab session. It waits for <body>, because this
 * script runs before the page is parsed.
 */
function showFallbackNotice() {
  if (noticeShown || readSession(NOTICE_KEY) === "1") return;
  noticeShown = true;
  writeSession(NOTICE_KEY, "1");

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", renderFallbackNotice, {
      once: true,
    });
  } else {
    renderFallbackNotice();
  }
}

/**
 * Name the browser and OS from a user agent string, for the report form.
 * Brave reports itself as Chrome.
 * @param {string} [userAgent] - navigator.userAgent.
 * @returns {string} For example "Firefox 159 on Windows".
 */
function describeBrowser(userAgent = "") {
  // Edge and Opera also contain "Chrome/", so check them first.
  const browsers = [
    ["Firefox", "Firefox"],
    ["Edg", "Edge"],
    ["OPR", "Opera"],
    ["Chrome", "Chrome"],
  ];
  let browser = "Unknown browser";
  for (const [token, name] of browsers) {
    const match = new RegExp(`${token}/(\\d+)`).exec(userAgent);
    if (match) {
      browser = `${name} ${match[1]}`;
      break;
    }
  }

  // Android user agents can also contain "Linux", so check it first.
  const systems = [
    [/Android/, "Android"],
    [/iPhone|iPad/, "iOS"],
    [/Windows/, "Windows"],
    [/CrOS/, "ChromeOS"],
    [/Mac OS X|Macintosh/, "macOS"],
    [/Linux/, "Linux"],
  ];
  const system = systems.find(([pattern]) => pattern.test(userAgent));
  return system ? `${browser} on ${system[1]}` : browser;
}

/**
 * The issue form for reporting the fallback, filled in with what the extension
 * knows. The Short's query string (e.g. a share ID) is left out.
 * @returns {string} A github.com URL.
 */
function reportUrl() {
  let version = "unknown";
  try {
    version = (globalThis.browser ?? globalThis.chrome).runtime.getManifest()
      .version;
  } catch {
    // Leave it as "unknown"; the reporter can fill it in.
  }
  const params = new URLSearchParams({
    template: REPORT_TEMPLATE,
    link: window.location.origin + window.location.pathname,
    versions: `Extension ${version}, ${describeBrowser(window.navigator?.userAgent)}`,
    details: describeFailure(),
  });
  return `${REPORT_URL}?${params}`;
}

const NOTICE_CSS = `
  .notice {
    position: fixed;
    left: 50%;
    bottom: 24px;
    transform: translateX(-50%);
    z-index: 2147483647;
    box-sizing: border-box;
    width: max-content;
    max-width: min(440px, calc(100vw - 32px));
    padding: 12px 40px 12px 16px;
    border-radius: 12px;
    background: #212121;
    color: #fff;
    box-shadow: 0 4px 16px rgb(0 0 0 / 0.4);
    font: 14px/1.4 Roboto, Arial, sans-serif;
  }
  @media (max-width: 600px) {
    /* Clear m.youtube.com's bottom navigation bar. */
    .notice { bottom: 72px; }
  }
  p { margin: 0 0 6px; }
  strong { font-weight: 500; }
  a { color: #3ea6ff; }
  .links {
    display: flex;
    align-items: center;
    gap: 16px;
    margin: 10px 0 0;
  }
  .report {
    padding: 6px 14px;
    border-radius: 18px;
    background: #3ea6ff;
    color: #0f0f0f;
    font-weight: 500;
    text-decoration: none;
  }
  .report:hover { background: #65b8ff; }
  button {
    position: absolute;
    top: 6px;
    right: 6px;
    width: 28px;
    height: 28px;
    padding: 0;
    border: 0;
    border-radius: 50%;
    background: transparent;
    color: inherit;
    font: 20px/28px Arial, sans-serif;
    cursor: pointer;
  }
  button:hover { background: rgb(255 255 255 / 0.15); }
`;

/**
 * @param {string} href - Where the link goes.
 * @param {string} text - The link text.
 * @returns {HTMLAnchorElement} A link that opens in a new tab.
 */
function newTabLink(href, text) {
  const link = document.createElement("a");
  link.href = href;
  link.target = "_blank";
  link.rel = "noopener";
  link.textContent = text;
  return link;
}

/**
 * Add the notice to the page. It lives in a shadow root so YouTube's styles
 * don't reach it, and it closes itself after NOTICE_TIMEOUT_MS.
 */
function renderFallbackNotice() {
  if (document.getElementById(NOTICE_ID)) return;

  const host = document.createElement("div");
  host.id = NOTICE_ID;
  const root = host.attachShadow({ mode: "open" });

  const style = document.createElement("style");
  style.textContent = NOTICE_CSS;

  const box = document.createElement("div");
  box.className = "notice";
  box.setAttribute("role", "status");

  const title = document.createElement("p");
  const strong = document.createElement("strong");
  strong.textContent = "YouTube Shorts Normal Player";
  title.append(strong);

  const message = document.createElement("p");
  message.textContent =
    "YouTube keeps sending this Short back to the Shorts player, so it can't open " +
    "in the normal player. It looks like a YouTube test on some accounts, and on " +
    "some browsers when signed out. Please report it so we can see how many " +
    "people it affects.";

  const links = document.createElement("p");
  links.className = "links";
  const report = newTabLink(reportUrl(), "Report it");
  report.className = "report";
  links.append(report, newTabLink(HELP_URL, "Learn more"));

  const close = document.createElement("button");
  close.type = "button";
  close.setAttribute("aria-label", "Close");
  close.textContent = "×";
  close.addEventListener("click", () => host.remove());

  box.append(title, message, links, close);
  root.append(style, box);
  (document.body ?? document.documentElement).append(host);
  setTimeout(() => host.remove(), NOTICE_TIMEOUT_MS);
}

// In-page navigation. YouTube's redirect from /watch to /shorts/ is its answer to a
// full page load. When YouTube navigates inside the page (a click on a video), it
// asks its API for the video instead (POST /youtubei/v1/get_watch), and in December
// 2026 that didn't redirect, so a Short that YouTube bounces still opened in the
// normal player that way. This fires YouTube's own navigation event on <ytd-app>,
// the desktop site's app element. m.youtube.com has no <ytd-app>: its app element is
// <ytm-app>, and its navigation event is "navigate" on the window, which asks the
// same API. YouTube could start redirecting in its API too, so the Shorts player and
// notice stay as the backup. Only bounced tabs use this: elsewhere a full page load
// is simpler and doesn't depend on YouTube's internals.
// How long YouTube gets to open the normal player after the event.
const IN_PAGE_TIMEOUT_MS = 8000;
// How long to wait for YouTube's app to finish starting up.
const APP_READY_TIMEOUT_MS = 10000;
// If YouTube sends a Short back to the Shorts player this soon after it opened in
// the normal player, the in-page navigation counts as failed. Otherwise the two
// players could take turns forever.
const IN_PAGE_BOUNCE_MS = 10000;
// YouTube's ID for the watch page, which its own watch links carry.
const WATCH_ROOT_VE = 3832;
// m.youtube.com's app element.
const MOBILE_APP = "ytm-app";
// The Shorts that were already reloaded once in this tab after the in-page
// navigation failed (see reloadOnce): a JSON array of video IDs.
const RELOADED_KEY = "youtubeShortsNormalPlayer:reloaded";
// How many of them to remember. An older one may be reloaded again, which is harmless.
const RELOADED_MAX = 50;
// The last Short whose in-page navigation waited while the tab was hidden (see
// noteHiddenWait), so the page after a reload can tell the report form.
const HIDDEN_WAIT_KEY = "youtubeShortsNormalPlayer:hiddenWait";
// What the report form says about each way the in-page navigation can fail. The
// reports didn't say which step failed, and most reporters didn't answer questions.
const FAILURE_TEXT = {
  "app-not-ready": `YouTube's page didn't finish starting within ${APP_READY_TIMEOUT_MS / 1000} seconds`,
  "not-started": `YouTube didn't start opening the normal player within ${IN_PAGE_TIMEOUT_MS / 1000} seconds`,
  "not-finished":
    "YouTube started opening the normal player but ended up somewhere else",
  "sent-back":
    "YouTube sent the Short back to the Shorts player right after it opened in the normal player",
  "no-app": "The page had no YouTube app to open the normal player with",
};

// YouTube's app has finished a navigation on this page, so it can take ours.
let appReady = false;
// The page has finished loading (the window's load event). m.youtube.com's app
// loads the code that asks the API for a video after it starts. Until then its
// navigation loads /watch?pbj=1 instead, which YouTube redirects to /shorts/ too, so
// on m.youtube.com the in-page navigation also waits for this.
let pageLoaded = document.readyState === "complete";
// A YouTube navigation is running. Ours waits for it to finish.
let navigating = false;
// The current navigation came from the back or forward button. Cleared once its
// yt-navigate-start has been handled, or at yt-navigate-finish.
let historyNavigation = false;
// An in-page navigation waiting for YouTube's app: { app, videoId, run, timer }.
let pendingInPage = null;
// The in-page navigation being checked: { videoId, fail, timer, started, late }.
// started: YouTube began opening the normal player for it. late: the check timed
// out while YouTube was still at it.
let inPageCheck = null;
// The last Short that opened in the normal player this way: { videoId, at }.
let lastInPage = null;
// Videos that YouTube kept on the Shorts player on this page, so they aren't tried again.
const failedInPage = new Set();
// The waits above that are running (see visibleTimeout): { fn, ms, id }.
const visibleTimers = new Set();
// How the in-page navigation failed on this page, for the report form:
// { reason, reloaded, hidden }, or null. reason is a key of FAILURE_TEXT.
let failure = null;
// In-memory copy of HIDDEN_WAIT_KEY, for when sessionStorage is blocked.
let hiddenWaitId = null;

/**
 * @returns {boolean} True if the tab isn't showing, like a tab opened in the background.
 */
function isPageHidden() {
  return document.visibilityState === "hidden";
}

/**
 * Start a visible timer's setTimeout, unless it's running or the tab is hidden.
 * @param {{ fn: () => void, ms: number, id: number|null }} timer
 */
function startVisibleTimer(timer) {
  if (timer.id !== null || isPageHidden()) return;
  timer.id = setTimeout(() => {
    timer.id = null;
    visibleTimers.delete(timer);
    timer.fn();
  }, timer.ms);
}

/**
 * Like setTimeout, but only counts while the tab is showing: it waits for a hidden
 * tab to show, and starts over each time the tab shows again. The in-page
 * navigation's waits use it. In December 2026 a Firefox user (issue #105) found that
 * Shorts opened in a new tab stayed in the Shorts player, and that reloading the tab
 * fixed it. Firefox doesn't start YouTube's app in a tab opened in the background
 * until the user switches to it, so the waits ran out before the app could start.
 * @param {() => void} fn
 * @param {number} ms
 * @returns {{ fn: () => void, ms: number, id: number|null }} For clearVisibleTimeout.
 */
function visibleTimeout(fn, ms) {
  const timer = { fn, ms, id: null };
  visibleTimers.add(timer);
  startVisibleTimer(timer);
  return timer;
}

/**
 * @param {{ id: number|null }} timer - From visibleTimeout.
 */
function clearVisibleTimeout(timer) {
  visibleTimers.delete(timer);
  if (timer.id !== null) clearTimeout(timer.id);
  timer.id = null;
}

/**
 * The tab was hidden or shown: stop the visible timers, or start them over.
 */
function onVisibilityChange() {
  noteHiddenWait();
  for (const timer of visibleTimers) {
    if (isPageHidden()) {
      if (timer.id !== null) clearTimeout(timer.id);
      timer.id = null;
    } else {
      startVisibleTimer(timer);
    }
  }
  // The switch was turned on while the tab was hidden.
  if (switchWhenShown && !isPageHidden()) {
    switchWhenShown = false;
    redirectIfOnShorts();
  }
}

/**
 * If the tab is hidden while an in-page navigation waits, remember that Short for
 * the report form.
 */
function noteHiddenWait() {
  const videoId = inPageCheck?.videoId ?? pendingInPage?.videoId;
  if (!videoId || !isPageHidden()) return;
  hiddenWaitId = videoId;
  writeSession(HIDDEN_WAIT_KEY, videoId);
}

/**
 * @param {string} videoId
 * @returns {boolean} True if an in-page navigation to videoId waited while the tab
 *   was hidden, on this page or the one before a reload.
 */
function waitedHidden(videoId) {
  return hiddenWaitId === videoId || readSession(HIDDEN_WAIT_KEY) === videoId;
}

/**
 * @returns {string} What the extension saw, for the report form's details field.
 *   Nothing about the user or their account.
 */
function describeFailure() {
  const yesNo = (value) => (value ? "yes" : "no");
  return [
    `Failed: ${FAILURE_TEXT[failure?.reason] ?? "unknown"}`,
    `Reloaded first: ${failure ? yesNo(failure.reloaded) : "unknown"}`,
    `Waited in a background tab: ${failure ? yesNo(failure.hidden) : "unknown"}`,
  ].join("\n");
}

/**
 * Run fn once the page is parsed. This script runs before that.
 * @param {() => void} fn
 */
function afterParse(fn) {
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", fn, { once: true });
  } else {
    fn();
  }
}

/**
 * Run fn once the window's load event has fired. If the page is left before it
 * finishes loading, fn never runs.
 * @param {() => void} fn
 */
function afterLoad(fn) {
  if (pageLoaded) {
    fn();
  } else {
    window.addEventListener("load", fn, { once: true });
  }
}

/**
 * @returns {Element|null} YouTube's app element: <ytd-app> on the desktop site,
 *   <ytm-app> on m.youtube.com, or null if the page has neither.
 */
function findApp() {
  return document.querySelector(`ytd-app, ${MOBILE_APP}`);
}

/**
 * @param {Element} app - The page's <ytd-app> or <ytm-app>.
 * @returns {boolean} True if YouTube's app can take a navigation now: a navigation
 *   of its own has finished on this page, none is running, and on m.youtube.com the
 *   page has loaded.
 */
function isAppIdle(app) {
  return (
    appReady && !navigating && (app.localName !== MOBILE_APP || pageLoaded)
  );
}

/**
 * Run fn when YouTube's app can take a navigation (see isAppIdle). A newer call
 * replaces a waiting one.
 * @param {Element} app - The page's <ytd-app> or <ytm-app>.
 * @param {string} videoId - The Short that fn opens.
 * @param {() => void} fn
 * @param {() => void} onTimeout - Called instead if the app isn't ready within
 *   APP_READY_TIMEOUT_MS, counted while the tab is showing.
 */
function whenAppIdle(app, videoId, fn, onTimeout) {
  if (pendingInPage) clearVisibleTimeout(pendingInPage.timer);
  pendingInPage = null;
  if (isAppIdle(app)) {
    fn();
    return;
  }
  const timer = visibleTimeout(() => {
    pendingInPage = null;
    onTimeout();
  }, APP_READY_TIMEOUT_MS);
  pendingInPage = { app, videoId, run: fn, timer };
  noteHiddenWait();
}

/**
 * Run the waiting in-page navigation, if there is one and YouTube's app can take it.
 */
function runPendingInPage() {
  if (!pendingInPage || !isAppIdle(pendingInPage.app)) return;
  const { run, timer } = pendingInPage;
  pendingInPage = null;
  clearVisibleTimeout(timer);
  run();
}

/**
 * @param {string} videoId
 * @returns {boolean} True if the page is the normal player for videoId.
 */
function isWatching(videoId) {
  const url = new URL(window.location.href);
  return url.pathname === "/watch" && url.searchParams.get("v") === videoId;
}

/**
 * See whether the in-page navigation opened the normal player.
 * @param {boolean} timedOut - True once IN_PAGE_TIMEOUT_MS has passed.
 */
function checkInPage(timedOut) {
  if (!inPageCheck) return;
  const { videoId, fail, timer } = inPageCheck;
  if (isWatching(videoId)) {
    clearVisibleTimeout(timer);
    inPageCheck = null;
    lastInPage = { videoId, at: Date.now() };
    // Opening this Short again later on this page should work the same way.
    lastTarget = null;
  } else if (timedOut) {
    // YouTube is still opening the normal player (a slow connection), so let
    // yt-navigate-finish decide.
    if (inPageCheck.started && navigating) {
      inPageCheck.late = true;
      return;
    }
    const { started } = inPageCheck;
    inPageCheck = null;
    fail(started ? "not-finished" : "not-started");
  }
}

/**
 * Ask YouTube's app to open the Short in the normal player, the way a click on a
 * video does.
 * @param {Element} app - The page's <ytd-app> or <ytm-app>.
 * @param {URL} watchUrl - The Short's /watch URL.
 * @param {(reason: string) => void} fail - Called if the page isn't the normal
 *   player for the Short within IN_PAGE_TIMEOUT_MS, counted while the tab is
 *   showing. reason is "not-started" or "not-finished" (see FAILURE_TEXT).
 */
function navigateInPage(app, watchUrl, fail) {
  const videoId = watchUrl.searchParams.get("v");
  const url = watchUrl.pathname + watchUrl.search;
  const endpoint = {
    commandMetadata: {
      webCommandMetadata: {
        url,
        webPageType: "WEB_PAGE_TYPE_WATCH",
        rootVe: WATCH_ROOT_VE,
      },
    },
    watchEndpoint: { videoId },
  };
  const mobile = app.localName === MOBILE_APP;
  // m.youtube.com's "navigate" event also needs the URL.
  let detail = mobile ? { href: url, endpoint } : { endpoint };
  // Firefox: the page can only read an object from a content script once it's
  // copied into the page. Chrome copies event details between them by itself.
  if (typeof cloneInto === "function") detail = cloneInto(detail, window);

  if (inPageCheck) clearVisibleTimeout(inPageCheck.timer);
  inPageCheck = {
    videoId,
    fail,
    timer: visibleTimeout(() => checkInPage(true), IN_PAGE_TIMEOUT_MS),
    started: false,
    late: false,
  };
  noteHiddenWait();
  if (mobile) {
    window.dispatchEvent(new CustomEvent("navigate", { detail }));
  } else {
    app.dispatchEvent(
      new CustomEvent("yt-navigate", { detail, bubbles: true, composed: true })
    );
  }
}

/**
 * @returns {string[]} The Shorts already reloaded once in this tab.
 */
function readReloaded() {
  try {
    const ids = JSON.parse(readSession(RELOADED_KEY) ?? "[]");
    return Array.isArray(ids) ? ids : [];
  } catch {
    return [];
  }
}

/**
 * Load the Short's page again, once per Short per tab, so the in-page navigation
 * gets another try. In December 2026 a signed-in user (issue #99) found that it
 * sometimes failed, leaving the Shorts page without its buttons as if YouTube's app
 * had stopped partway, and that reloading the page fixed it. The page comes back
 * with FALLBACK_PARAM, which the allow rule lets through, so the tab stays marked.
 * @param {string} videoId
 * @returns {boolean} True if the page is reloading. False if this Short was
 *   reloaded once already, or if sessionStorage is blocked: without it the next
 *   page couldn't tell, and could reload forever.
 */
function reloadOnce(videoId) {
  const ids = readReloaded();
  if (ids.includes(videoId)) return false;
  writeSession(
    RELOADED_KEY,
    JSON.stringify([...ids, videoId].slice(-RELOADED_MAX))
  );
  if (!readReloaded().includes(videoId)) return false;
  const url = new URL(`/shorts/${videoId}`, window.location.origin);
  url.searchParams.set(FALLBACK_PARAM, "1");
  window.location.replace(url.href);
  return true;
}

/**
 * Open a Short in the normal player with an in-page navigation, in a tab where
 * YouTube redirects full page loads of /watch to /shorts/. If that fails, reloads
 * the page to try again, once per Short per tab, and after that shows the notice.
 * Shows the notice without a reload if the page has loaded with no <ytd-app> or
 * <ytm-app> to navigate with.
 * @param {URL} watchUrl - The Short's /watch URL.
 */
function openInPage(watchUrl) {
  const videoId = watchUrl.searchParams.get("v");
  if (failedInPage.has(videoId)) {
    showFallbackNotice();
    return;
  }
  // YouTube kept the Short on the Shorts player, so don't try it again on this page.
  // reason says how, for the report form (a key of FAILURE_TEXT).
  const giveUp = (reason) => {
    failedInPage.add(videoId);
    failure = {
      reason,
      reloaded: readReloaded().includes(videoId),
      hidden: waitedHidden(videoId),
    };
    showFallbackNotice();
  };
  const fail = (reason) => {
    if (!reloadOnce(videoId)) giveUp(reason);
  };
  // YouTube sent the Short back to the Shorts player right after it opened in the
  // normal player, so opening it again would only start that over.
  if (
    lastInPage &&
    lastInPage.videoId === videoId &&
    Date.now() - lastInPage.at < IN_PAGE_BOUNCE_MS
  ) {
    lastInPage = null;
    fail("sent-back");
    return;
  }
  const start = (app) =>
    whenAppIdle(
      app,
      videoId,
      () => navigateInPage(app, watchUrl, fail),
      () => fail("app-not-ready")
    );
  afterParse(() => {
    const app = findApp();
    if (app) {
      start(app);
      return;
    }
    // Decide that the page has no app only once it has loaded. When something sends
    // the page elsewhere while it's loading, Firefox stops it there and fires
    // DOMContentLoaded on the part it has, which has no app yet, but it never fires
    // load. In December 2026 a Firefox user saw the notice flash on a blank page
    // that way (in an AMO review): BlockTube's "Block Youtube Shorts videos" option
    // sends every Shorts page to the home page as it loads.
    afterLoad(() => {
      const loadedApp = findApp();
      if (loadedApp) {
        start(loadedApp);
        return;
      }
      // A reload wouldn't give the page an app to navigate with.
      giveUp("no-app");
    });
  });
}

/**
 * yt-navigate-start, with a URL we could read. If the user went somewhere else
 * (a click, or the back or forward button), drop a waiting in-page navigation and
 * stop checking a running one, so neither takes them back to the Short or shows
 * the notice. Keep both if YouTube is opening that Short: in the normal player
 * (our navigation), or in the Shorts player, which the check then counts as failed.
 * @param {string} url - Where YouTube is navigating to.
 */
function onNavigateStart(url) {
  let target;
  try {
    target = new URL(url, window.location.origin);
  } catch {
    return;
  }
  const shortsId = getShortsVideoId(target.pathname);
  const watchId =
    target.pathname === "/watch" ? target.searchParams.get("v") : null;

  if (
    pendingInPage &&
    (historyNavigation || shortsId !== pendingInPage.videoId)
  ) {
    clearVisibleTimeout(pendingInPage.timer);
    pendingInPage = null;
    // So opening that Short again isn't skipped as already handled.
    lastTarget = null;
  }
  if (!inPageCheck) return;
  if (watchId === inPageCheck.videoId && !historyNavigation) {
    inPageCheck.started = true;
  } else if (historyNavigation || shortsId !== inPageCheck.videoId) {
    clearVisibleTimeout(inPageCheck.timer);
    inPageCheck = null;
    lastTarget = null;
  }
}

/**
 * yt-navigate-finish (state-navigateend on m.youtube.com): YouTube's app finished a
 * navigation, so a waiting in-page navigation can go, and a running one can be
 * checked.
 */
function onNavigateFinish() {
  appReady = true;
  navigating = false;
  historyNavigation = false;
  checkInPage(Boolean(inPageCheck && inPageCheck.late));
  runPendingInPage();
}

/**
 * The window's load event. On m.youtube.com a waiting in-page navigation may have
 * been waiting for it.
 */
function onPageLoad() {
  pageLoaded = true;
  runPendingInPage();
}

// The last URL handleRedirect decided on. One navigation can trigger several
// checks (and the MutationObserver fires many times), so each target is handled once.
let lastTarget = null;

/**
 * Fallback redirect for the current page. Covers direct loads, links followed
 * from outside YouTube, in-app navigation, and any anchor that wasn't rewritten in time.
 * @param {string} target - The URL being opened, absolute or relative (e.g., "/shorts/12345")
 */
function handleRedirect(target) {
  if (!enabled || switchWhenShown) return;
  const watchUrl = toWatchUrl(target);
  if (!watchUrl || watchUrl.href === lastTarget) return;
  lastTarget = watchUrl.href;

  // YouTube sends this tab's Shorts back to the Shorts player, so redirecting
  // would only reload the page.
  if (isFallbackActive()) {
    // The in-page navigation adds a history entry, so the back button leads to
    // the Short's Shorts page. Leave it there instead of going forward again.
    if (historyNavigation) return;
    openInPage(watchUrl);
    return;
  }
  if (isRedirectLoop(watchUrl.searchParams.get("v"))) {
    markFallback();
    openInPage(watchUrl);
    return;
  }
  window.location.replace(watchUrl.href);
}

/**
 * Redirect if the page is already on a Shorts URL. Just a string check unless it
 * matches, so it's cheap enough to run on every batch of DOM mutations.
 */
function redirectIfOnShorts() {
  if (window.location.pathname.startsWith("/shorts/")) {
    handleRedirect(window.location.href);
  }
}

/**
 * Rewrite a single anchor's href from /shorts/ID to /watch?v=ID, in place, so
 * middle-click, "open in new tab", and "copy link" get the normal player. A plain
 * left-click doesn't use the href (YouTube's router navigates from its own data),
 * so handleRedirect catches those.
 * @param {Element} a - A candidate anchor element.
 */
function rewriteAnchor(a) {
  const href = a.getAttribute("href");
  // Cheap reject before constructing a URL.
  if (!href || href.indexOf("/shorts/") === -1) return;

  const url = toWatchUrl(href);
  if (!url) return;

  // Preserve the original relative/absolute form to match YouTube's own markup.
  const isAbsolute = /^https?:\/\//i.test(href);
  const rewritten = isAbsolute
    ? url.href
    : url.pathname + url.search + url.hash;
  a.setAttribute("href", rewritten);
  rewrittenLinks.set(a, { original: href, rewritten });
}

/**
 * Rewrite every Shorts anchor within a DOM subtree. The root itself may be an anchor.
 * @param {Node} root - An element or document to scan.
 */
function rewriteShortsLinks(root) {
  // Only elements (1) and documents (9) can be queried.
  if (root.nodeType !== 1 && root.nodeType !== 9) return;

  if (root.matches && root.matches('a[href*="/shorts/"]')) rewriteAnchor(root);
  if (root.querySelectorAll) {
    root.querySelectorAll('a[href*="/shorts/"]').forEach(rewriteAnchor);
  }
}

// The on/off switch (issue #116). The toolbar popup and a keyboard shortcut set
// it, through background.js, which also turns rules.json off. While it's off,
// Shorts open in the Shorts player: nothing here redirects or rewrites links.
// Must match ENABLED_KEY in background.js and popup.js.
const ENABLED_KEY = "enabled";

// Whether the switch is on. null until it's been read from storage, and treated
// as off until then, so a Short isn't redirected before the setting is known.
let enabled = null;
// The switch was turned on while the tab was hidden. The tab's Short opens in the
// normal player once the tab shows, so a tab in the background doesn't start
// playing a video by itself.
let switchWhenShown = false;
// The links that rewriteAnchor changed: anchor -> { original, rewritten } hrefs,
// so turning the switch off can put them back.
const rewrittenLinks = new WeakMap();

/**
 * Put back the Shorts links that rewriteAnchor changed, unless YouTube has since
 * given the anchor another link (it reuses anchors).
 */
function restoreShortsLinks() {
  for (const a of document.querySelectorAll('a[href*="/watch"]')) {
    const link = rewrittenLinks.get(a);
    if (!link) continue;
    rewrittenLinks.delete(a);
    if (a.getAttribute("href") === link.rewritten) {
      a.setAttribute("href", link.original);
    }
  }
}

/**
 * Drop a waiting in-page navigation and stop checking a running one, so neither
 * opens the normal player or shows the notice.
 */
function cancelInPage() {
  if (pendingInPage) clearVisibleTimeout(pendingInPage.timer);
  pendingInPage = null;
  if (inPageCheck) clearVisibleTimeout(inPageCheck.timer);
  inPageCheck = null;
}

/**
 * Follow the switch.
 * @param {boolean} value - True if Shorts should open in the normal player.
 */
function setEnabled(value) {
  if (value === enabled) return;
  const firstRead = enabled === null;
  enabled = value;
  if (!enabled) {
    switchWhenShown = false;
    cancelInPage();
    restoreShortsLinks();
    return;
  }
  // So the page's Short isn't skipped as already handled.
  lastTarget = null;

  // 0. A Short that background.js let through because YouTube refused the normal
  // player for it.
  if (takeFallbackParam()) markFallback();

  // 1. Fallback redirect (runs as soon as the switch has been read, right after
  // the script is injected). When the user turns the switch on later, the Short
  // they're watching opens in the normal player at once, or when its tab shows.
  if (firstRead || !isPageHidden()) {
    handleRedirect(window.location.href);
  } else {
    switchWhenShown = true;
  }

  // Sweep anything already present when the script runs.
  rewriteShortsLinks(document);
}

// How many changes to the switch have arrived, so a read can tell whether one
// arrived while it waited.
let switchChanges = 0;

/**
 * @returns {object|undefined} The extension's storage API. It needs the storage
 *   permission.
 */
function extensionStorage() {
  return (globalThis.browser ?? globalThis.chrome)?.storage;
}

/**
 * Read the switch from storage and follow it. Without the storage API, the switch
 * counts as on, and this runs synchronously.
 * @param {() => void} [then] - Called once the switch has been followed.
 */
function readSwitch(then = () => {}) {
  const storage = extensionStorage();
  if (!storage?.local) {
    setEnabled(true);
    then();
    return;
  }
  const changesBefore = switchChanges;
  storage.local.get(ENABLED_KEY).then(
    (items) => {
      // A change that arrived while this waited is newer, so it wins.
      if (switchChanges === changesBefore) {
        setEnabled(items[ENABLED_KEY] !== false);
      }
      then();
    },
    () => {
      if (enabled === null) setEnabled(true);
      then();
    }
  );
}

/**
 * Read the switch, and follow its changes.
 */
function watchSwitch() {
  extensionStorage()?.onChanged?.addListener((changes, area) => {
    if (area === "local" && ENABLED_KEY in changes) {
      switchChanges++;
      setEnabled(changes[ENABLED_KEY].newValue !== false);
    }
  });
  readSwitch();
}

/**
 * YouTube's app started a navigation (yt-navigate-start, or state-navigatestart on
 * m.youtube.com).
 * @param {unknown} url - Where it's navigating to, from the event's detail. Not a
 *   string if the detail couldn't be read.
 */
function navigateStarted(url) {
  navigating = true;
  if (typeof url !== "string") return;
  onNavigateStart(url);
  handleRedirect(url);
  // That was the navigation the back or forward button started, if any. Clear the
  // flag now rather than at yt-navigate-finish, so a click right after it (which
  // cuts that navigation short) isn't taken for the back button too.
  historyNavigation = false;
}

// 2. Listen for YouTube internal navigation. This event is fired by YouTube's own
// framework before the next page starts loading. Only the desktop site fires it
// (m.youtube.com doesn't) and its detail is undocumented, so the URL check in the
// observer below is the backstop.
document.addEventListener("yt-navigate-start", (e) =>
  navigateStarted(e.detail?.url)
);
// Fired when that navigation is done, and after the first page has loaded. The
// in-page navigation waits for it.
document.addEventListener("yt-navigate-finish", onNavigateFinish);
// m.youtube.com fires these on the window instead (in December 2026), with the URL
// in detail.href. The desktop site doesn't fire them.
window.addEventListener("state-navigatestart", (e) =>
  navigateStarted(e.detail?.href)
);
window.addEventListener("state-navigateend", onNavigateFinish);
window.addEventListener("load", onPageLoad);
// A tab opened in the background was shown, or the user switched away. The in-page
// navigation's waits only count while the tab is showing.
document.addEventListener("visibilitychange", onVisibilityChange);
// The back and forward buttons. This listener runs before YouTube's own, so the
// flag is set before YouTube starts the navigation.
window.addEventListener("popstate", () => {
  historyNavigation = true;
});

// 3. Proactively rewrite Shorts links in the DOM so new tabs and copied links get
// the normal player.
// YouTube is a single-page app that streams content in lazily and recycles anchor
// nodes (virtualized lists), so we watch for both added nodes and href changes.
// A rewritten href no longer contains "/shorts/", so the attribute mutation it
// triggers is rejected by rewriteAnchor's cheap check -- no infinite loop.
const observer = new MutationObserver((mutations) => {
  // The switch is off, or hasn't been read yet. Turning it on sweeps the page.
  if (!enabled) return;

  // Opening a Short always changes the DOM, so this also catches navigations that
  // fire no YouTube event (m.youtube.com, or a detail we couldn't read).
  redirectIfOnShorts();

  for (const mutation of mutations) {
    if (mutation.type === "attributes") {
      if (mutation.target.nodeType === 1) rewriteAnchor(mutation.target);
    } else {
      for (const node of mutation.addedNodes) rewriteShortsLinks(node);
    }
  }
});

observer.observe(document.documentElement, {
  childList: true,
  subtree: true,
  attributes: true,
  attributeFilter: ["href"],
});

// 4. A page restored from the back/forward cache isn't loaded again, so neither the
// DNR rule nor the check above sees it. It also keeps its old lastTarget, which
// would block clicking the same Short again.
// The switch may have changed while the page was in the cache, so read it again
// first.
window.addEventListener("pageshow", (e) => {
  if (!e.persisted) return;
  lastTarget = null;
  readSwitch(redirectIfOnShorts);
});

// 5. Read the switch. Steps 0 and 1 and the sweep in setEnabled run once it's on.
watchSwitch();
