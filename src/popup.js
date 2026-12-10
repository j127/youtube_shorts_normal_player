// Toolbar popup: shows whether the extension can run on YouTube and lets the user
// grant access. Without host access nothing works (no content script, no DNR
// redirect), and users can take it away: Firefox lets them revoke MV3 host
// permissions, and Chrome has "Site access: On click".
//
// It also has the on/off switch (issue #116), for people who sometimes want to
// watch Shorts in the Shorts player. background.js does the switching.

const api = globalThis.browser ?? globalThis.chrome;

// Must match host_permissions in manifests/*.json (scripts/popup.test.js checks).
const YOUTUBE_ORIGINS = ["*://*.youtube.com/*"];
// The switch, in storage.local. A missing value means on. Must match ENABLED_KEY
// in background.js and main.js.
const ENABLED_KEY = "enabled";
// Must match SET_ENABLED_MESSAGE in background.js.
const SET_ENABLED_MESSAGE = "setEnabled";
// The keyboard shortcut's command, from commands in manifests/*.json.
const TOGGLE_COMMAND = "toggle-enabled";

const statusEl = document.getElementById("status");
const grantButton = document.getElementById("grant");
const switchEl = document.getElementById("enabled");
const shortcutEl = document.getElementById("shortcut");

// The last access check: true, false, or null if it failed. undefined until then.
let access;
// Whether the switch is on.
let enabled = true;

/**
 * Show what the extension is doing on YouTube.
 */
function showStatus() {
  if (access === undefined) return;
  if (access === null) {
    statusEl.className = "warn";
    statusEl.textContent = "Couldn't check access to YouTube.";
  } else if (!access) {
    statusEl.className = "warn";
    statusEl.textContent = "No access to YouTube, so Shorts aren't redirected.";
  } else if (enabled) {
    statusEl.className = "ok";
    statusEl.textContent =
      "Active on YouTube. Shorts open in the normal player.";
  } else {
    statusEl.className = "off";
    statusEl.textContent = "Off. Shorts open in the Shorts player.";
  }
  grantButton.hidden = access !== false;
}

/**
 * Show whether the extension has access to YouTube.
 * @param {boolean|null} hasAccess - null if the check failed.
 */
function render(hasAccess) {
  access = hasAccess;
  showStatus();
}

/**
 * Show the switch.
 * @param {boolean} value - True if it's on.
 */
function showEnabled(value) {
  enabled = value;
  switchEl.checked = value;
  switchEl.disabled = false;
  showStatus();
}

async function refresh() {
  try {
    render(await api.permissions.contains({ origins: YOUTUBE_ORIGINS }));
  } catch {
    render(null);
  }
}

async function readSwitch() {
  try {
    const items = await api.storage.local.get(ENABLED_KEY);
    showEnabled(items[ENABLED_KEY] !== false);
  } catch {
    showEnabled(true);
  }
}

/**
 * A shortcut the way the keyboard labels its keys. Chrome gives Mac shortcuts as
 * symbols, like "⌃⇧S". Firefox gives them as names, like "MacCtrl+Shift+S",
 * where Ctrl is the Command key and Alt is the Option key. Macs have no keys
 * labeled Ctrl or Alt.
 * @param {string} shortcut - From commands.getAll().
 * @param {boolean} mac - True on macOS.
 * @returns {string} Like "Alt+Shift+S", or "Control+Shift+S" on a Mac.
 */
function formatShortcut(shortcut, mac) {
  const symbols = {
    "⌃": "Control",
    "⌥": "Option",
    "⇧": "Shift",
    "⌘": "Command",
  };
  const symbolic = /^([⌃⌥⇧⌘]+)(.+)$/u.exec(shortcut);
  if (symbolic) {
    return [...[...symbolic[1]].map((s) => symbols[s]), symbolic[2]].join("+");
  }
  const macNames = { MacCtrl: "Control", Ctrl: "Command", Alt: "Option" };
  return shortcut
    .split("+")
    .map((key) => (mac && macNames[key]) || key)
    .join("+");
}

async function showShortcut() {
  try {
    const commands = await api.commands.getAll();
    const shortcut = commands.find((c) => c.name === TOGGLE_COMMAND)?.shortcut;
    // The user removed it, or another extension already had the keys.
    if (!shortcut) return;
    const { os } = await api.runtime.getPlatformInfo();
    shortcutEl.textContent = `Shortcut: ${formatShortcut(shortcut, os === "mac")}`;
    shortcutEl.hidden = false;
  } catch {
    // Firefox for Android has no commands API, or shortcuts.
  }
}

grantButton.addEventListener("click", () => {
  // Call request() directly in the click handler: Firefox only allows it while
  // handling user input. Firefox may also close the popup while its prompt is open.
  api.permissions.request({ origins: YOUTUBE_ORIGINS }).then(render, refresh);
});

switchEl.addEventListener("change", () => {
  showEnabled(switchEl.checked);
  api.runtime
    .sendMessage({ type: SET_ENABLED_MESSAGE, enabled: switchEl.checked })
    .then(
      (result) =>
        typeof result === "boolean" ? showEnabled(result) : readSwitch(),
      readSwitch
    );
});

// The keyboard shortcut, pressed while the popup is open.
api.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && ENABLED_KEY in changes) {
    showEnabled(changes[ENABLED_KEY].newValue !== false);
  }
});

document.getElementById("version").textContent =
  `Version ${api.runtime.getManifest().version}`;

readSwitch();
refresh();
showShortcut();
