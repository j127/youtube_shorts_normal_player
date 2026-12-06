## Project Overview

This is a cross-browser extension that makes YouTube Shorts open in the normal YouTube player. It rewrites Shorts links in the page, redirects Shorts requests at the network layer, and redirects any Shorts URL that still loads. The extension supports both Firefox (desktop and Android) and Chrome/Chromium using Manifest V3.

## Architecture

The extension makes Shorts (`/shorts/VIDEO_ID`) open in the normal watch player (`/watch?v=VIDEO_ID`) using three layers, plus a fallback for when YouTube refuses:

1. **DOM link rewriting** (`src/main.js`): a `MutationObserver` watches added nodes and `href` changes and rewrites Shorts anchors to the watch URL in place, so opening a Short in a new tab (middle-click, Ctrl/Cmd-click) or copying its link gives the normal player. A plain left-click doesn't use the `href`: YouTube's router navigates from its own data (`reelWatchEndpoint`), so layer 3 handles those. YouTube adds links lazily and recycles anchor nodes, which is why `href` changes are observed too. A rewritten `href` no longer contains `/shorts/`, so the mutation it triggers is ignored and there is no loop. Only YouTube hosts are rewritten (external links in descriptions can have `/shorts/` paths), and `/shorts` (the feed) and `/@channel/shorts` (channel tab) are left alone.
2. **Network-layer redirect** (`src/rules.json`): `declarativeNetRequest` rules redirect top-level (`main_frame`) `/shorts/` requests before the page loads, covering direct, typed, reloaded, and external Shorts links. Rule 1 (higher priority) handles URLs with a query string and keeps it; rule 2 handles the rest. Rule 3 (highest priority) is an `allow` rule for Shorts URLs carrying `ysnp_fallback=1`, which layer 4 uses.
3. **Fallback redirect** (`src/main.js`): any remaining `/shorts/VIDEO_ID` URL is redirected with `location.replace`. The new URL is built from the target URL and keeps the target's query parameters, never the query of the page being left. It runs:
   - on initial load;
   - on YouTube's desktop SPA event `yt-navigate-start`, the earliest signal, using its `detail.url`;
   - on every `MutationObserver` batch while the page URL is a Short. This is the backstop, because `m.youtube.com` navigates to Shorts without firing `yt-navigate-start` (or any other YouTube navigation event), and the event's `detail` is undocumented and can be unreadable from a content script;
   - on `pageshow` for pages restored from the back/forward cache.

   Each target is handled once per page. A `sessionStorage` loop guard allows at most two redirects in a row of the same video, each within 10 seconds of the last, so a YouTube-side bounce from `/watch` back to `/shorts` can't reload forever.

4. **Shorts player fallback** (`src/background.js`, `src/main.js`): for some signed-in accounts YouTube's server answers `/watch?v=VIDEO_ID` with a redirect to `/shorts/VIDEO_ID` (issue #27). Since December 2026 it does this to some signed-out visitors too, decided per visitor cookie: in a test without cookies, about 1 in 12 new visitors got the redirect, and a bounced visitor's cookies got it for every Short. With layer 2 that loops until the browser shows a "too many redirects" error, and layer 3's guard can't help because no page loads. The background script watches `webRequest.onHeadersReceived` for a YouTube `/watch` response that redirects to `/shorts/` (a 3xx status and its `Location` header, which can be relative and, from YouTube, is `http://`), and adds a session DNR rule (priority 3, between the redirects and the allow rule, ID hashed from the video ID so re-adding replaces it) that sends that Short to `/shorts/VIDEO_ID?ysnp_fallback=1`. Rule 3 lets that through, so the loop ends on the Shorts player. It doesn't use `onBeforeRedirect`, because Firefox doesn't report the redirect there when a service worker answers the page load with its navigation preload response, which YouTube's service worker does. To reproduce that locally, a test server needs a service worker that enables `registration.navigationPreload` and answers navigations with `event.preloadResponse`. `main.js` then removes the parameter with `history.replaceState`, marks the tab in `sessionStorage` so later Shorts in it aren't redirected with a page load (no reload per swipe), and opens the Short in the normal player with an in-page navigation. YouTube's redirect answers full page loads only: when YouTube navigates inside the page, its router asks `POST /youtubei/v1/get_watch` for the video, and in December 2026 that didn't redirect. So `main.js` dispatches YouTube's own `yt-navigate` event on `<ytd-app>` (the desktop site's app element) with a `watchEndpoint` for the video. In Firefox the event's `detail` goes through `cloneInto` first, because the page can't read a content script's object otherwise; Chrome copies it by itself. It waits until YouTube's app is idle (the first `yt-navigate-finish`, and none in progress), up to 10 seconds, and counts it a success if the URL becomes `/watch?v=VIDEO_ID` within 8 seconds. A back or forward button navigation (`popstate`) to a Short in a marked tab is left alone, so the back button isn't undone. This was tested end to end in Chrome and Firefox against a signed-out visitor that YouTube bounces, not yet with a bounced signed-in account. Only marked tabs use it: elsewhere a page load is simpler and doesn't depend on YouTube's internals. If there's no `<ytd-app>` (`m.youtube.com`) or the in-page navigation fails, `main.js` doesn't try that Short again on that page and shows a notice once per tab, in a shadow root, for 30 seconds. The notice asks every affected user to report it (the owner wants to know how widespread this is): **Report it** opens the `.github/ISSUE_TEMPLATE/shorts-player-notice.yaml` issue form with `link` (the Short, without its query) and `versions` (extension version and browser, from `describeBrowser`) filled in through query parameters, and the form's `youtube-bounce` label counts the reports. The pinned issue #54 tracks the problem for users (#27 was the original report), and the notice form, the bug report form, and the README send people there for updates. `scripts/main.test.js` checks the form exists and has those field ids. **Learn more** links to the README section. Layer 3's loop guard tripping marks the tab the same way. Session rules clear on browser restart or extension update. Until then that Short loads in the Shorts player first in every tab, even signed out, before the in-page navigation moves it, so the issue forms' signed-out test says to use a new tab and a different Short. Other Shorts in a new tab try the normal player again. `ysnp_fallback` is defined in `background.js`, `main.js`, and `rules.json`; `scripts/rules.test.js` checks they match.

`src/main.js` is a plain content script (not a module) injected at `document_start` on `*://*.youtube.com/*`. `src/background.js` is a plain script too: Firefox loads it as an MV3 event page (`background.scripts`) and Chrome as a service worker (`background.service_worker`), so it registers its listener at the top level. There is no bundler and there are no runtime dependencies: everything in `src/` ships as-is.

The toolbar popup (`src/popup.html`, `src/popup.js`) shows whether the extension has host access to YouTube and has a button that requests it. Without that access neither the content script nor the DNR rules run, and users can take it away (Firefox lets them revoke MV3 host permissions; Chrome has "Site access: On click").

### Manifests

Both manifests use Manifest V3 and share `content_scripts`, `host_permissions`, the `declarativeNetRequestWithHostAccess` and `webRequest` permissions, the `declarative_net_request` ruleset (`rules.json`), and the `action` popup (`popup.html`). Keep their versions and descriptions in sync; `scripts/manifests.test.js` checks that the shared keys match. `background` is the one key that differs: Firefox uses `scripts`, Chrome uses `service_worker`.

- **Firefox** (`manifests/firefox.json`): adds `browser_specific_settings.gecko` (extension ID, `strict_min_version` 113, `data_collection_permissions`) and `gecko_android` (`strict_min_version` 142, so AMO lists it for Firefox for Android). The data-collection key needs Firefox 140+ (Android 142+), which causes the one known `web-ext lint` warning about desktop's `strict_min_version`.
- **Chrome** (`manifests/chrome.json`): no Gecko-specific settings.

### Build

`scripts/build.sh` copies `src/*` into `_build/firefox` and `_build/chrome`, copies `manifests/<browser>.json` into each as `manifest.json`, adds `LICENSE`, and then runs `web-ext build` to zip each one into `_build/artifacts/<browser>/`. Tests are `scripts/*.test.js`, run with `bun test`. Tests for `src/` live there too, because everything in `src/` ships. `main.test.js`, `background.test.js`, and `popup.test.js` run the plain scripts in a `node:vm` context with stubbed browser globals.

### Releasing

Cut a release when the owner asks for one, and after merging a release PR, without being asked:

1. On a branch, run `just bump_version x.y.z`, commit it as "Release x.y.z" with a body like "Bump version 1.6.1 -> 1.6.2 in package.json and both manifests.", and merge the PR (merge commit) once CI passes and the owner has approved the merge.
2. Tag the merge commit on `main` with an annotated tag, `git tag -a vx.y.z <merge commit>`. The message is a title line and then `- ` bullets of user-visible changes, like the existing `v1.6.x` tags. Push it with `git push origin vx.y.z`.
3. The tag starts `.github/workflows/release.yml`. It runs `just check`, then `just release_check "$GITHUB_REF_NAME"` (the versions match the tag, and the tree is clean), then `just release_zips` (builds, then collects `youtube_shorts_normal_player-x.y.z-{firefox,chrome}.zip` in `_build/release/`). Then it creates a **draft** GitHub release with those two zips and notes generated from the merged PRs.
4. Check that the workflow passed and the draft has the two zips, then tell the owner. The owner publishes the draft and uploads the Firefox zip to AMO and the Chrome zip to the Chrome Web Store. AMO doesn't need the source code, because the extension is plain JavaScript that ships as-is (no bundling or minifying), so the answer to AMO's "Do you need to submit source code?" is No.

# Instructions

Do not read, grep, cat, or otherwise look at or edit any files or directories that are blocked by `.gitignore`.

NEVER commit code that contains AI agent attribution. Do NOT add the agent name (e.g. Claude, Generated with Claude Code, Co-Authored-By Claude) anywhere in commit messages, PR descriptions, or other Git/GitHub messages.

Git history & merges: Never rewrite or force-push shared history (especially main) unless I ask. Merge PRs with a merge commit -- don't squash, and don't rebase-merge.

Default to using Bun instead of Node.js. That means use commands like `bunx` instead of `npx`.

Write tests for all code.

The task runner is [just](https://github.com/casey/just). `just` script names should be written in `snake_case`. Requires just >= 1.42 (the `dev` recipe uses `[parallel]`). Run `just` to list recipes. Key ones: `build`, `dev`, `dev_firefox`, `dev_chrome`, `dev_mobile`, `test`, `lint`, `format`, `check` (runs format_check, check_versions, test, lint), `bump_version <x.y.z>`, `release_check [vx.y.z]`, `release_zips`, `clean`. Build zips go to `_build/artifacts/{firefox,chrome}/`. Versions live in `package.json` and both `manifests/*.json`; use `just bump_version` to keep them in sync.

Bun and just are pinned in `mise.toml`; CI (`.github/workflows/ci.yml`) installs them with `jdx/mise-action` and runs `just check` on pull requests and pushes to `main`. The release workflow (`.github/workflows/release.yml`) does the same on version tags; see Releasing. Keep CI calling `just` recipes rather than duplicating commands in the workflow. Shell scripts (and `justfile` recipes) must run on bash 3.2, the version macOS ships as `/bin/bash`. Don't use bash 4+ features such as namerefs (`local -n`), negative array indexes, `mapfile`, associative arrays, or `${var,,}`, and remember that expanding an empty array with `"${arr[@]}"` is an unbound-variable error under `set -u` before bash 4.4.

NEVER remove comments from the code without asking. They sometimes contain important notes that are needed for later.

When writing markdown, don't wrap lines in the middle of a paragraph with single line breaks. Let the lines run their full length.

Note that `rm` and `ls` might be overriden with another bash script so you might need to type out the full paths like `/bin/rm` and `/bin/ls` to use the normal commands.

Your Turn Summary: End every substantive reply with a short bulleted list under a bold `Your turn` heading, covering only what I need to do. It goes last, after everything else in the message. Phrase each bullet as an action I take, and put any link or command I need inside the bullet. Leave out what you already did unless I have to check it. When there is nothing for me to do, say that in one bullet, such as waiting on a check to finish, so a missing list never has to be interpreted. Skip the list only on one-line conversational answers. Keep it to about five bullets. If it runs longer, the message is doing too much.
