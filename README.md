# YouTube Shorts Normal Player Browser Extension

This is a free browser extension that plays YouTube Shorts in the normal YouTube player.

It is designed for [Brave](https://brave.com/), Chrome, and Firefox (desktop and Android).

Download pages:

- [Chrome/Brave/Chromium](https://chrome.google.com/webstore/detail/youtube-shorts-normal-pla/ojdpihjfiedojdckbmipjgoehcemgbio)
- [Firefox](https://addons.mozilla.org/en-US/firefox/addon/youtube-shorts-normal-player/)

The YouTube Shorts player is annoying because you can't rewind videos, among other problems. This browser extension will automatically redirect all YouTube Shorts videos so that they play in the normal YouTube player. That will allow you to rewind the videos and view them just like any normal YouTube video.

The extension works in the background, so you don't need to pin it to the toolbar.

If Shorts stop opening in the normal player, open the browser's Extensions menu (the puzzle-piece icon next to the address bar) and click YouTube Shorts Normal Player, or click its toolbar button if you pinned it. On Firefox for Android, it's under Extensions in the browser menu. The panel that opens shows whether the extension is allowed to run on YouTube and lets you turn that back on.

## Turning it off

To watch Shorts in the Shorts player for a while, open the extension's panel (see above) and turn off **Open Shorts in the normal player**, or press Alt+Shift+S (Control+Shift+S on a Mac). The toolbar button shows "OFF" while it's off. Turn it back on the same way, and the Short you're watching opens in the normal player right away.

To change the shortcut in Firefox, open `about:addons`, click the gear button, and choose **Manage Extension Shortcuts**. In Chrome, Brave, or Edge, open `chrome://extensions/shortcuts`. Firefox for Android has no shortcuts, so use the switch in the panel there.

## When YouTube won't allow the normal player

For some signed-in accounts, and some signed-out visitors, YouTube sends every Short back to the Shorts player when it's opened in the normal player. It looks like something YouTube is testing: it decides per Google account, and when you're signed out, per browser, using YouTube's cookies. The same Shorts often open in the normal player with a different account. Redirecting again would only loop, so the extension lets the Short load in the Shorts player and then opens it in the normal player from inside the page, the way YouTube does when you click a video. YouTube hasn't been sending those back. Later Shorts in that tab go the same way, and so does that Short in any tab until you restart the browser, so you may see the Shorts player for a moment first. This works on the mobile site (`m.youtube.com`) too. If it doesn't work, the extension reloads the page and tries once more. If that doesn't work either, the Short stays in the Shorts player and a notice explains why. Other Shorts in a new tab try the normal player again.

If you see the notice, the only way to get the normal player for those Shorts, until YouTube stops doing this, is to watch them signed out: sign out of YouTube, or use a private window. If YouTube does it when you're signed out too, open a new private window: it starts with new cookies, so YouTube decides again. Extensions are off in private windows by default, so allow this one there first. In Firefox, open `about:addons`, click the extension, and set **Run in Private Windows** to **Allow**. In Chrome, Brave, or Edge, open `chrome://extensions`, click **Details** under the extension, and turn on the setting that allows it in Incognito (or private) windows.

No setting fixes this, but if you see the notice, please report it: each report helps show how many accounts YouTube is doing this to. The notice's **Report it** button opens [this form](https://github.com/j127/youtube_shorts_normal_player/issues/new?template=shorts-player-notice.yaml) with the details filled in, and every question on it is optional. It needs a free GitHub account. To hear about any progress, subscribe to [issue #54](https://github.com/j127/youtube_shorts_normal_player/issues/54).

## Development

Requirements:

- [Bun](https://bun.sh/) and [just](https://github.com/casey/just) (1.42 or newer). Both are pinned in `mise.toml`, so `mise install` gets the right versions.
- bash. The scripts only use bash 3.2 features, so the `/bin/bash` that comes with macOS works.

```bash
bun install
just        # list recipes
just dev    # build and run in Firefox and Chromium
just check  # format check, version check, tests, lint
```

`just build` writes the extension zips to `_build/artifacts/`.

CI (`.github/workflows/ci.yml`) runs `just check` on every pull request and on pushes to `main`.
