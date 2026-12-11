# WeChat screen capture (WechatOnCloud container)

Reads WeChat from the screen with Apple Vision OCR. What still uses it: the Mac Mini's capture of the WechatOnCloud
container (see "WeChat in a container"), which `wechat-login-watch` in worker-center reads to tell when that account
is logged out, and a probe that tells the same for another container without capturing its chats.

The MCP server, the database key extraction and the message export were removed on 2026-12-09: key extraction stopped
working on WeChat 4.1.15 / macOS 27, and the screenshot reader on the MacBook read too little to be worth its cost.
They, and the notes on why 4.1+ keys and sending failed, are in git history (`git show 4d1c1a2:packages/wechat/README.md`).

## Files

| File | Purpose |
|------|---------|
| `wechat_ocr.py` + `wxvision.swift` | Reads WeChat from the screen with Apple Vision OCR. No keys, no re-sign |
| `test_wechat_ocr.py` | Unit tests for the OCR parsers (synthetic lines): `python3 -m unittest test_wechat_ocr -v` |
| `wechat_scheduled.py`, `install_launchd.sh`, `launchd/` | Scheduled capture through launchd (see "Running it on a schedule"). Tests: `python3 -m unittest test_wechat_scheduled -v` |
| `container_snapshot.py` | The same OCR reader for WeChat for Linux in a [WechatOnCloud](https://github.com/Gloridust/WechatOnCloud) container (see "WeChat in a container"). Tests: `python3 -m unittest test_container_snapshot -v` |

## Reading WeChat by screenshot + OCR (works on 4.1.15, no keys)

```bash
python3 wechat_ocr.py            # capture now, print chat list + open chat, save under ~/.wechat-export/ocr/
python3 wechat_ocr.py --json     # same, as JSON
```

- It captures the main WeChat window (`screencapture -l`, so WeChat can sit behind other windows or on
  another display), runs Vision OCR (Chinese + English), and parses the chat list (name, last time,
  last-message preview, unread count) and the transcript of the chat that is open.
- Needs Screen Recording permission for the app that launches it (VS Code, Terminal). The Swift helper
  compiles itself on first run (`~/.wechat-export/bin/wxvision`).
- Output: `~/.wechat-export/ocr/` (`latest.md`, `latest.json`, `chats/<chat>.md`, `activity.jsonl`). Created
  `0700`, outside git.
- A capture and `--stitch` never click, so they never mark a chat as read. A background click
  (`postToPid`) on the chat list was tried on 2026-10-11 and WeChat ignored it; real input is only used by
  `--auto-read` below, which needs a quiet Mac.
- Limits: OCR is approximate. Group names are cut by WeChat itself, emoji are lost, a sticker or photo from
  a named sender (group chats) shows as `[non-text message]`, text printed on a sticker, cover or screenshot shows as `[image] <text>`, and each
  chat shows only its last preview unless it is the open chat. To get a
  chat's recent messages, leave that chat open in WeChat before the capture. History only covers moments a
  capture ran.
  An emoji-only or image-only bubble in a 1:1 chat gives Vision no text and no sender label, so there is
  nothing to mark it with and it is missing from the transcript. A fix would need the bubble found from pixels.
- Several days of one chat: open it in WeChat, then run `python3 wechat_ocr.py --stitch 90 --chat <name>` and
  scroll up slowly (about half a screen every 2 s). It captures every ~2 s, merges overlapping screens into
  one transcript and saves it under `chats/`. Scrolling faster than one screen per capture leaves a gap
  (reported as `skipped` frames). Only the open chat is captured, and nothing is scrolled for you: if you
  do not scroll during the run, the transcript stays at the one visible screen.
- Hands-free reading of several chats: `python3 wechat_ocr.py --auto-read [--top 5 | --chats A,B] [--days 3]
  [--idle 120] [--wait MINUTES]`. It uses real clicks and scroll-wheel events,
  so it needs Accessibility permission for the launching app, and it only runs after `--idle` seconds
  without keyboard or mouse input. It stops as soon as a key is pressed or the pointer moves, then puts the
  pointer and the frontmost app back. Chats are taken from the visible chat list (first N, skipping File
  Transfer, Subscriptions and similar), opened by clicking the row, and scrolled back until a time stamp
  older than `--days` shows. The scroll direction is learned on the first chat. Limits: opening a chat marks
  it read, on the phone too; emoji-heavy names come out garbled in the list, so the chat that actually
  opened is read and saved under its own header title; the Mac must be unlocked (with `--wait`, a locked
  screen counts as "not quiet yet" and the run waits for unlock plus `--idle`). A WeChat window on another
  desktop is raised first.
  `wxvision click/scroll` refuse unless a WeChat window is the topmost window at that point.
  Scroll size is calibrated (a wheel step of d moves the pane about d+50 pt; it starts at 30% of the pane and
  adapts). A screen that does not move (same text positions) means the top of the chat; a screen of only
  images keeps scrolling. The chat list is re-read before every click because it reorders on new messages, and
  with `--chats` the opened title must match the name or the chat is skipped (the row is found again and clicked
  once more before giving up). A chat-list title that Vision drops (a time with no name beside it, seen with a
  short name plus emoji) is re-read from a thin crop, and so is an open chat's header title. `--trace` prints every
  screen read to stderr (it contains chat text).
- How screens are joined: `wxvision ocr --rows x0,x1` hashes every pixel row of the chat pane (scroll bar left
  out). Rows that appear once on each of two screens vote for the scroll distance (at least 8 votes, twice the
  runner-up); every message then gets a position in the whole chat and a screen is merged by position, so a
  screen of stickers or one tall image still lines up and a message cut off at the top is replaced by its whole
  read. When the rows don't agree (an animated sticker, a new message arriving) the old text merge is the
  fallback: it needs one long message, or two, in common. On a recorded group chat this took screens that
  failed to line up from 25 of 49 to 1 of 49.
- What isn't a message: text in the avatar column at the right edge (Vision reads my avatar as "品"), a line
  on a picture (its left and right edges are not the plain pane or bubble colour; it is kept as `[image] ...`
  so it can still anchor a merge), the title-bar icons, and the input box.
- Debugging without clicking anything: `--auto-read --record` keeps every screen (PNG + raw OCR) in
  `~/.wechat-export/ocr/frames/<time>/`; `--replay <dir> [--trace]` re-parses a recording offline,
  `--reocr` OCRs its PNGs again after a `wxvision` change, `--write` replaces the saved transcripts with the
  replayed ones, and `--retidy` runs every saved transcript through the cleanup pass again (stamps, sender
  names read a few ways, time order).
- Saved transcripts (`chats/<chat>.md` and `.json`) keep real dates ("2026-10-10 08:08"), not "Yesterday", and a
  later capture is merged into the saved one when the screens overlap. A capture that shares no message with the
  saved one replaces it and the old file moves to `chats/_previous/`. A chat whose title OCRs a little differently
  each time (an emoji read as "い", "®", "。") still lands in the same file: `same_chat_title` treats names as one
  chat when one is a prefix of the other with at most 2 extra characters ("(N)" unread counts are ignored).
- Parser rules worth knowing: text starting right of x=420 pt is an outgoing bubble (`me`); in a 1:1 chat
  (title without a `(N)` member count) text left of x=321 pt is image content and is ignored; the window
  is usually 2x Retina, so all layout constants are in points and scaled by `ocr_width / window_width`.


### Running it on a schedule (launchd)

`wechat_scheduled.py snapshot` is one capture that never clicks, so it never marks a chat as read.
`wechat_scheduled.py auto-read` opens only the chats named in `~/.wechat-export/ocr/allowlist.txt` (one name
per line, `#` for comments) and only after 120 s without keyboard or mouse input; an empty list reads nothing.
Both print one log line and exit 0 when there is nothing to do: WeChat not running, no window (closed to the
menu bar), login screen, locked screen, Mac busy, previous run still going. They exit 1 only for a real
failure. Logs hold counts and reasons, never chat names or text.

```bash
./install_launchd.sh                # launcher app + snapshot every 15 min
./install_launchd.sh --auto-read    # also the allowlist auto-read at 10:00 and 20:00 (HOUR_1, HOUR_2)
./install_launchd.sh --uninstall    # boot out both agents, remove the app and the plists
```

- **Why a small app:** macOS ties Screen Recording and Accessibility to a program. The installer builds
  `~/Applications/WeChatOCR.app` (a Swift launcher with the python and script paths compiled in, two
  accepted modes) and the agents run that, so the grant covers one app and not every `python3`. It starts
  Python as a child process; an `exec` would hand the grant check back to `python3`.
- **Grants (by hand):** System Settings, Privacy & Security, Screen Recording, add `WeChatOCR`; add
  Accessibility too for auto-read. The app is ad-hoc signed, so a rebuild (re-running the installer) asks again.
- **Log:** `~/.wechat-export/ocr/launchd.log`. Test now: `launchctl kickstart -k gui/$(id -u)/dev.mingz.wechat-ocr.snapshot`.
- **Side effects:** snapshot marks nothing read. Auto-read marks the allowlisted chats read on the phone.
  Never put `--top N` on a schedule: it opens whatever is on top, including groups you have not read.
- Needs the Mac logged in (a LaunchAgent has no screen at the login window) and WeChat's window open; with
  the lid closed, or WeChat closed to the menu bar, runs skip.

### WeChat in a container (WechatOnCloud)

WechatOnCloud runs the official WeChat for Linux on an Xvnc display inside Docker, with a web panel to log in.
Its database is encrypted the same way (a key scan inside the container found 0 keys on 2026-11-06), so this
reads the container's screen instead, on the Mac that runs Docker (it needs Apple Vision):

```bash
python3 container_snapshot.py snapshot --print           # one capture of the container, never clicks
python3 container_snapshot.py read --chats "A,B" --print # open these chats and read back --days (default 2)
python3 container_snapshot.py read                       # the chats in ~/.wechat-export/ocr/allowlist.txt
./install_launchd.sh --container                         # snapshot every 15 min (label dev.mingz.wechat-ocr.container)
WECHAT_CONTAINER=woc-wx-xxxx ./install_launchd.sh --container  # same, pinned to one instance
python3 container_snapshot.py probe --instance woc-wx-yyyy     # logged in? one line to probe-woc-wx-yyyy.log
WECHAT_PROBE=woc-wx-yyyy ./install_launchd.sh --container      # the same agent probes it after each snapshot
```

- Capture is `docker exec <instance> xwd -root`, decoded to PNG in Python (the image's ffmpeg 5.1 can't read
  xwd from a pipe). The instance is `--instance`, `$WECHAT_CONTAINER`, or the one running `wechat-on-cloud`
  container. With two WeChat instances running and no pin, every run logs an error and nothing is captured,
  so a host that runs more than one pins the scheduled capture with `WECHAT_CONTAINER` at install; a
  reinstall keeps the pin already in the plist. No Screen Recording or Accessibility grant: nothing on the
  Mac's own screen is touched.
- The Linux client is laid out differently (list 60-300 px, pane from 300, title bar 33-80, input box 142 px
  high) and shows stamps in Chinese ("昨天21:31"). Every OCR box is mapped onto the Mac layout and every stamp
  into the Mac's English form ("Yesterday 21:31") before `wechat_ocr`'s parser runs, so the store, the
  transcripts and the merge are shared with the Mac path. The display is 1x, so every OCR pass runs at 2x.
- `read` clicks and scrolls with xdotool on the container's own display, so there is no idle gate; someone
  moving the pointer in the web panel still stops it. It marks the opened chats read on the phone, like
  `--auto-read`. Never put `--top N` on a schedule.
- Skips (exit 0, one log line): no container running, no WeChat window, logged out (the login window is
  showing: log in again from the panel; a host reboot does this too), a blank window, previous run still going, empty allowlist.
- `probe` is for a container whose chats are not captured: it only answers "still logged in?". One `xwd -root`
  (none when there is no window); OCR reads the search box band above the chat list (logged in) or a small
  window (the login window), never the chat list or the open chat; nothing is stored but one line appended to
  `~/.wechat-export/ocr/probe-NAME.log` (`--log` to change it): `ok: logged in, ...`, `skip: WeChat is logged
  out, ...`, `skip: no WeChat window ...`, `skip: can't tell ...` or `error: ...`, the form `wechat-login-watch`
  parses (a line with "logged out" is a logout). A small window with no login text read still counts as the
  login window, by size, as the snapshot has decided since 2026-11-06. `WECHAT_PROBE` (or `--probe A,B`) makes
  each scheduled `snapshot` probe those containers after its own capture; their lines never go to `launchd.log`.
  A reinstall keeps the list already in the plist, `WECHAT_PROBE=` clears it.
- Seen live (2026-11-06): a new message shows in the next capture; an unread badge is found but not its number
  (Vision can't read the white digit on red), so `unread` is 1 for any count, as on the Mac when the preview has
  no `[N]`; an emoji-only message has no text to read and is left out; the xdotool wheel scrolls the pane.
  Not yet seen: group chats (sender labels are assumed at the bubble edge, x~371).

