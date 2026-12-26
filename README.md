<p align="center">
  <img src="assets/omp-mobile-logo.svg" width="64" height="64" alt="OMP Mobile logo">
</p>

<h1 align="center">OMP Mobile</h1>

<p align="center">
  <a href="README.md">English</a> ·
  <a href="README.zh-CN.md">简体中文</a>
</p>

<p align="center">Your oh-my-pi sessions, on your phone.</p>

OMP Mobile is a native phone app for [oh-my-pi](https://github.com/can1357/oh-my-pi) (OMP), with a small daemon on each computer. Start, follow and steer OMP sessions from the phone: transcript, tool calls, approvals, and the sessions you started in a terminal.

- **Native app:** The app draws the transcript, tool cards, thinking, Markdown and composer itself, in OMP's own look (Geist, JetBrains Mono, the π mark). No WebView, no web page.
- **A transcript you can follow:** each stretch of tool calls folds into one card that shows the step running now and sums itself up when done ("Edited 2 files, ran 3"); tap a step for its command, diff and output. The view stays on the newest message while you are at the bottom and stays put while you read back.
- **The whole transcript:** images the user sent and images tools produce (screenshots, opened files), edit diffs with their intent, tool results, Markdown tables, OMP's todo list, context usage and queued messages.
- **Model switching:** tap the model in the composer to pick from OMP's catalog — grouped by provider and searchable — and set its thinking level. The model chip follows the session when it changes.
- **Photos to the agent:** attach photos from the library or the camera; they are downscaled on the phone and sent with your message.
- **Files to the agent:** attach any file on the phone (a PDF, a document, a spreadsheet, a zip, code) with `+` → File. It is saved on the computer and the agent is told where, so it reads it with its own tools; the chat shows it as a card with its name and size. Up to 100 MB each, in a daemon's session or a herdr terminal's alike.
- **Files from the agent:** ask for one ("send me the report", "send me a screenshot") and the agent sends it with the `send_to_phone` tool of the omp-mobile plugin: a picture shows in the chat, anything else as a card to open, share or save. Files it only writes or edits stay on the computer.
- **Image viewer:** tap any picture in a chat to see it full screen: pinch or double-tap to zoom, drag, swipe between the chat's pictures, drag down to close; save it to the phone, share it or copy it.
- **Approvals on the phone:** OMP's own tool approvals and questions arrive as a sheet, and the turn waits for your answer.
- **Terminal sessions:** Sessions you started in a terminal on the computer are listed too and continue on the phone. One still open in a terminal waits until that terminal exits.
- **Notifications:** Android notifications for approvals, questions, and finished turns while the app is in the background.
- **All your machines:** Pair each computer by QR code and give it a name on the phone. Tap a chat's title for every session on every computer — searchable, with what needs you first. The app opens on the computer you used last; a reopened chat shows at once, also offline.
- **Search and fork:** Search a computer's sessions by title and by anything said in them; a hit opens the chat at that message. Long-press a session to fork it whole, or long-press a message in a chat to fork from there. A fork is a new session; the original file is never changed, even while a terminal has it open.
- **Tailscale, or a relay:** The daemon listens on the computer's Tailscale address and admits only your own devices. Without Tailscale, it can be reached through the open-source ds-harness-remote relay, end-to-end encrypted.
- **An OMP plugin:** `/mobile` in OMP starts the daemon in the background and shows the pairing code. The daemon keeps running after the terminal closes.

## Getting started

### Prerequisites

- On every computer: OMP 18.x
- [Tailscale](https://tailscale.com) signed in to the same account on the computer and the phone, or the relay (below)
- An Android phone

### Computer

Install the plugin into OMP on every computer:

```bash
omp plugin install omp-mobile
```

Then in OMP, run `/mobile`. It starts the daemon in the background, bound to the computer's Tailscale address, and shows a pairing code above the composer until the phone connects. The daemon runs on the Bun inside OMP and outlives the terminal and OMP; `/mobile status` shows it and `/mobile stop` ends it. After `omp plugin upgrade omp-mobile`, `omp-mobile restart` puts the running daemon on the new version with the same settings, once no session is mid-turn (safe to run from a phone session). Phone sessions start in the directory where you ran `/mobile` the first time.

Without the plugin, the same daemon runs from npm (Node.js 22.19 or newer) in the foreground: `npm install -g omp-mobile`, then `omp-mobile --host tailscale --cwd ~/project`. It prints the same code.

### Phone

Install the APK from the [releases page](https://github.com/Rinai-R/omp-mobile/releases). In the app, tap **Add computer (+)**.

- **With an account (recommended):** sign in with GitHub, Google or Zhihu (or email and password) on the public [ds-harness-remote](https://github.com/liguobao/ds-harness-remote) relay. The sheet lists the account's computers; **Add a new computer** shows a one-time code (`ABCD-EFGH`, ten minutes, one use). On the computer, run `/mobile login ABCD-EFGH` in OMP, or `omp-mobile relay login ABCD-EFGH` in a terminal: the computer joins the account with no password of its own (the relay is turned on if the daemon ran without it), and the phone adds it by itself.
- **Other ways:** **Scan to pair** the QR code the computer shows, **Direct address** for a Tailscale or LAN address and token (a pairing link can be pasted there too), or **Self-hosted relay** for your own server.

#### Sessions and automations

Tap a computer to open its sessions. Use the buttons beside its name to search or start a session. The Sessions badge counts waiting sessions. Requests on other directly reachable or anonymously paired computers link to their chats. Account-based relay pairing exposes only presence for unselected computers.

With the app and daemon on v0.10.0 or later, open **Automations** on the selected computer. Enter a prompt and working directory, choose a future time on the phone's clock, then review and confirm. Each run opens a new OMP session with the computer's usual tool approval policy and may consume paid model credits. Check the result by opening the session from the task.

The daemon saves schedules beside its session registry. It can run them while the phone is disconnected. Keep the computer awake and the daemon running. It skips missed runs and avoids overlapping runs of the same task. Repeats use fixed intervals of one hour, 24 hours or seven days, so local time can shift with daylight saving time. Pause repeats or remove a schedule to prevent future runs. Removing a schedule leaves existing sessions intact.

#### Sessions in herdr

When the computer runs herdr-core terminals (`hc`), a session whose omp runs in one opens on the phone through herdr instead of being taken over: the omp stays in its terminal, the phone types into it once your own draft there is sent or cleared, Stop interrupts it, and its tool approvals and questions show their dialog box with keys that go in only while that dialog is still up. Messages arrive whole as omp writes them. `omp-mobile --herdr off` turns it off; `--herdr on` refuses to fall back to a takeover while herdr is down.

With OMP 19.4.3 or later and omp-mobile installed in that omp (the plugin that provides `/mobile`), its tool approvals reach the phone as native approvals instead, with OMP's own choices (approve once, for this session, the `always-ask-cached` folder and file grants, deny). The terminal's dialog stays up: whichever answers first wins and the other closes. An approval only the terminal may answer, one with provider safety checks or raised by `tools.restrictedFolders`, still shows the terminal's dialog with keys.

Two limits: herdr has no compare-and-set for keys, so if you answer the same dialog in the terminal in the instant between the phone's check and its keys, those keys land on whatever omp shows next. And a phone message waits for a draft you are typing in an attached terminal (it goes in on its own once you send or clear yours); text put in with `hc keys` does not count as typing and can be joined to it.

#### Sessions in Rex

The same holds for an omp in a [Rex](https://www.superlogical.com/rex) terminal: it is listed with a Rex tag (and, open, its Rex session's name), and opens on the phone without a takeover. Messages, Stop, photos, model and thinking-level changes, files, native tool approvals and dialog keys work as in herdr. The daemon reads the blocks from the Rex server's own API and follows their events: whether omp is idle, working or waiting comes from what omp reports to Rex, not from reading the screen. A phone message is pasted into the block and Enter pressed, without waiting for a draft: Rex has none to wait for, and while the phone drives a terminal nobody types in it there.

Nothing to configure when Rex.app is installed and running. The daemon finds the server like this, first match wins:

1. `--rex-socket <path>`: the server's Unix socket (Rex.app's is `~/Library/Application Support/rex/server.sock`).
2. `--rex-bin <path>`: that rex CLI's `rex whoami --json --autostart=false` names the socket.
3. `rex` on PATH, else Rex.app's own CLI (`/Applications/Rex.app/Contents/Helpers/Rex Server.rex/Contents/MacOS/rex`), asked the same way.

The daemon never starts Rex. Rex not installed, not running, or older than control API revision 24 (Rex 0.1.0-preview.25) only means its sessions open the old way; the daemon logs that once and looks again (within a minute), so a Rex started later is picked up without a restart. `omp-mobile --rex off` turns it off, `--rex on` refuses to fall back to a takeover while Rex is down.

#### Through the relay (no Tailscale)

The daemon can also be reached through the public relay of [ds-harness-remote](https://github.com/liguobao/ds-harness-remote) (`https://dsh.r2049.cn`), with no Tailscale and no account. In OMP run `/mobile relay` (or start the daemon with `omp-mobile --relay` and run `omp-mobile relay pair`). Scan the code it shows (**Other ways → Scan to pair**), or paste its link into **Direct address**; the phone shows the computer's key fingerprint and an 8-digit code, which you type where the computer asks. Traffic is end-to-end encrypted between the phone and the daemon (Noise IK, both keys pinned); the relay only forwards ciphertext. Everything works as over Tailscale. `omp-mobile relay status` lists paired phones, `omp-mobile relay revoke <id>` removes one, and removing the computer on the phone ends the pairing too.

With both ends updated, the phone tries a direct WebRTC data channel first. The Computers screen shows the path that answered the latest check. **LAN** uses a local route, **P2P** uses another direct route, and **Relay** forwards encrypted data through the server. The server still handles discovery, authorization and signaling on all three paths. A server that offers STUN can help peers behind NAT find a direct route. If negotiation fails, the phone falls back to Relay.

With both ends on v0.10.0 or later, the phone acknowledges received file and snapshot chunks. This bounds queued data and lets short replies through during large transfers. Older peers still use the original tunnel framing.

Direct negotiation exchanges network addresses with the paired device through the signaling service. To disable it, restart the daemon with `OMP_MOBILE_FORCE_RELAY=1`. The daemon also uses Relay when its optional `@roamhq/wrtc` binary is unavailable. The authenticated `/status` response reports `relay.mode` (`Mixed` for simultaneous different paths, `Disconnected` with no phone connected).

A device on your Tailscale account that has the token can run anything OMP can on that computer.

#### Self-hosted relay with account login

The phone and daemon sign in to the same self-hosted relay account, exchanging the password for persistent device credentials. The server discovers computers and forwards encrypted traffic when needed. See the [upstream server documentation](https://github.com/liguobao/ds-harness-remote/tree/main/apps/server) for deployment and `DSH_SERVER_STUN_URLS` configuration.

In the app, **Other ways → Self-hosted relay** takes the server's address and offers what that server supports: its browser sign-ins, or account and password. Once signed in, computers join the same way as on the public relay, with `/mobile login <code> <url>` (the app shows the command with the address). On a server that cannot make computer codes, start the daemon with `omp-mobile --relay <url>` and sign the computer in with `omp-mobile relay login <email>` or `/mobile login`; the password prompt hides input and later starts only need `--relay <url>`. To sign out, use `omp-mobile relay logout` or `/mobile logout`.

The app reuses saved credentials to discover additional computers. Account-based connections keep one active tunnel because the self-hosted server replaces concurrent connections from the same client device; other computers' online status comes from the relay. Switching computers closes the previous tunnel first. Anonymous pairing uses its existing connection flow.

## Development

- `daemon`: the computer side (Node.js), which runs OMP in RPC mode and serves the app
- `app`: the phone app (Expo, React Native)
- `app/modules/omp-attention`: the Android notification service (Kotlin)

```bash
npm install
npm run typecheck
npm test                         # daemon and app

npm start -w @omp-mobile/app     # Expo dev server

# Android APK (JDK 17, Android SDK); app/android is generated, not committed
cd app && npx expo prebuild --platform android --clean --no-install
cd android && ./gradlew assembleRelease
```

Against an emulator, run the daemon from the checkout with `npm run daemon -- --host 127.0.0.1` and forward the port with `adb reverse tcp:7390 tcp:7390`. How the daemon works, its options and HTTP API, and the source map are in [ARCHITECTURE.md](ARCHITECTURE.md).

A release is a `v<version>` tag on `main` whose version matches `package.json`, `daemon/package.json`, `app/package.json` and `app/app.json`, with a matching section in [CHANGELOG.md](CHANGELOG.md). CI then publishes `omp-mobile` to npm and a GitHub Release with the APK.

## License

Apache-2.0. OMP Mobile is not affiliated with oh-my-pi or Tailscale.
