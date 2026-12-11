"""Tests for the WechatOnCloud container path. Synthetic data only: no docker, no Vision, no real data dir.

Standard library only: python3 -m unittest test_container_snapshot -v
"""

import contextlib
import fcntl
import io
import re
import struct
import tempfile
import unittest
import zlib
from pathlib import Path
from unittest import mock

import container_snapshot as c
import wechat_ocr as w
import wechat_scheduled as s

W, H = 1060, 782


def box(x, y, bw, bh, text):
    return {"x": x, "y": y, "w": bw, "h": bh, "text": text, "conf": 1.0}


# Positions measured on a real 1060x782 frame of WeChat for Linux (2026-11-06); the names and text are made up.
LIST = [
    box(116, 96, 90, 18, "Alice Synthetic"),
    box(116, 117, 74, 15, "see you at five"),
    box(260, 98, 30, 14, "09:32"),
    box(117, 163, 80, 12, "Bob Synthetic"),
    box(238, 162, 52, 14, "昨天21:30"),
    box(116, 181, 169, 17, "You've added Bob. Greetings ar..."),
    box(118, 227, 58, 17, "微信团队"),
]
STAMPS = [
    box(650, 93, 67, 18, "昨天21:31"),
    box(650, 190, 64, 20, "昨天21:32"),
    box(662, 266, 37, 20, "09:21"),
    box(660, 420, 38, 20, "09:32"),
]
FULL = LIST + STAMPS + [
    box(80, 50, 46, 15, "Q.搜索"),
    box(314, 49, 100, 20, "Alice Synthetic"),  # chat title
    box(899, 10, 144, 15, "x。-立"),  # window buttons
    box(933, 47, 106, 18, "0、G："),  # title bar icons
    box(379, 137, 64, 23, "hi there"),
    box(319, 363, 37, 36, "品"),  # an incoming avatar read as text, right beside the next bubble
    box(382, 370, 30, 18, "你好"),
    box(382, 467, 60, 18, "test chat"),
    box(545, 227, 272, 21, "You've added Alice. Greetings are shown above."),
    box(938, 315, 38, 15, "Hello"),
    box(887, 524, 83, 18, "how to test?"),
    box(999, 743, 28, 15, "发送"),
]


def fake_ocr(helper, png, *args):
    if "--crop" in args:
        x0 = int(args[args.index("--crop") + 1].split(",")[0])
        if x0 == c.L_LIST:
            return {"w": W, "h": H, "lines": LIST}
        if x0 == int((c.L_PANE + W) / 2 - 100):
            return {"w": W, "h": H, "lines": STAMPS}
        return {"w": W, "h": H, "lines": []}
    return {"w": W, "h": H, "paper": [250, 250, 250], "lines": FULL, "reds": [], "rows": list(range(1, H + 1))}


def xwd(pixels, width, height, byte_order=0, bpp=32, ncolors=256, bpl=None):
    """A minimal XWD file: header, window name, colormap, ZPixmap of 0x00RRGGBB pixels in bpp/8 bytes,
    each row zero-padded to bpl."""
    name = b"xwdump\x00"
    hsize = 100 + len(name)
    size = max(bpp // 8, 1)
    bpl = bpl or width * size
    head = struct.pack(">25I", hsize, 7, 2, 24, width, height, 0, byte_order, 32, byte_order, 32, bpp, bpl,
                       4, 0xFF0000, 0xFF00, 0xFF, 8, ncolors, ncolors, width, height, 0, 0, 0)
    px = [struct.pack("<I", p)[:size] if byte_order == 0 else struct.pack(">I", p)[4 - size:] for p in pixels]
    body = b"".join(b"".join(px[y * width:(y + 1) * width]).ljust(bpl, b"\x00") for y in range(height))
    return head + name + b"\x00" * (12 * ncolors) + body


def png_pixels(data):
    """(width, height, rows of (r, g, b)) of a filter-0 RGB PNG as xwd_to_png writes it."""
    width, height = struct.unpack(">II", data[16:24])
    idat = data.index(b"IDAT")
    size = struct.unpack(">I", data[idat - 4:idat])[0]
    raw = zlib.decompress(data[idat + 4:idat + 4 + size])
    rows, stride = [], 1 + width * 3
    for y in range(height):
        r = raw[y * stride + 1:(y + 1) * stride]
        rows.append([tuple(r[i:i + 3]) for i in range(0, len(r), 3)])
    return width, height, rows


class MappingTests(unittest.TestCase):
    def test_anchor_points(self):
        self.assertEqual(c.map_x(c.L_PANE), w.LIST_RIGHT)  # pane edge onto the Mac pane edge
        self.assertEqual(c.map_y(c.L_BODY_TOP + 1), w.BODY_TOP + 1)
        self.assertLess(c.map_y(49), w.TITLE_H)  # the title bar text lands in the Mac title band
        self.assertEqual(c.map_y(10), 0)  # window buttons collapse to the top edge
        self.assertLess(c.map_x(371), w.LABEL_LEFT)  # a group sender label at the bubble edge (assumed, unseen)...
        self.assertGreater(c.map_x(378), w.LABEL_LEFT)  # ...and incoming bubble text (~378) fall either side

    def test_round_trip(self):
        for x in (20, 100, 116, 200, 289, 300, 380, 700, 1000):
            self.assertAlmostEqual(c.unmap_x(c.map_x(x)), x, delta=0.01)
        for y in (40, 60, 81, 300, 639):
            self.assertAlmostEqual(c.unmap_y(c.map_y(y)), y, delta=0.01)

    def test_mac_size_keeps_body_and_pane(self):
        Wm, Hm = c.mac_size(W, H)
        self.assertEqual(Wm, W - c.DX)
        self.assertEqual(Hm - w.INPUT_H, round(c.map_y(H - c.L_INPUT_H)))  # same body bottom in both layouts

    def test_mac_rows_line_up_with_mapped_boxes(self):
        rows = list(range(1, H + 1))
        out = c.mac_rows(rows, H)
        self.assertEqual(len(out), c.mac_size(W, H)[1])
        for y in (c.L_BODY_TOP + 1, 300, H - c.L_INPUT_H - 1):
            self.assertEqual(out[round(c.map_y(y))], rows[y])
        self.assertEqual(set(out[:w.BODY_TOP]) | set(out[-w.INPUT_H:]), {0})  # outside the body: blank, ignored
        self.assertIsNone(c.mac_rows(None, H))

    def test_chinese_stamps_become_the_english_the_parser_knows(self):
        cases = {
            "昨天21:31": "Yesterday 21:31",
            "昨天 21:31": "Yesterday 21:31",
            "今天 09:05": "09:05",
            "星期三 08:00": "Wednesday 08:00",
            "星期日 8:00": "Sunday 8:00",
            "11月3日 21:31": "11/3 21:31",
            "2025年11月3日 21：31": "11/3 21:31",
            "11月3日": "11/3",
            "↓ 3条新消息": "new message",
            "[3条] see you": "[3] see you",
            "你好": "你好",
            "昨天下午见": "昨天下午见",
        }
        for zh, en in cases.items():
            self.assertEqual(c.en_text(zh), en, zh)
            if ":" in en:
                self.assertTrue(w.is_stamp(en) or w.TIME_STAMP.match(en), en)


class SnapshotTests(unittest.TestCase):
    def setUp(self):
        p = mock.patch.object(c, "_ocr", side_effect=fake_ocr)
        self.ocr = p.start()
        self.addCleanup(p.stop)

    def snap(self):
        ocr, side, stamps = c.ocr_window("helper", Path("x.png"), W, H)
        Wm, Hm = c.mac_size(W, H)
        return w.build_snapshot({"w": Wm, "h": Hm}, ocr, side, stamps, "2026-11-06T10:00:00")

    def test_chat_list(self):
        rows = [{k: r[k] for k in ("chat", "time", "preview", "unread")} for r in self.snap()["chat_list"]]
        self.assertEqual(rows, [
            {"chat": "Alice Synthetic", "time": "09:32", "preview": "see you at five", "unread": 0},
            {"chat": "Bob Synthetic", "time": "Yesterday 21:30", "preview": "You've added Bob. Greetings ar...", "unread": 0},
        ])

    def test_open_chat(self):
        chat = self.snap()["open_chat"]
        self.assertEqual(chat["title"], "Alice Synthetic")
        got = [(m["t"], m["side"], m["sender"], m["text"]) for m in chat["messages"]]
        self.assertEqual(got, [
            ("Yesterday 21:31", "in", "Alice Synthetic", "hi there"),
            ("Yesterday 21:32", "system", "", "You've added Alice. Greetings are shown above."),
            ("09:21", "out", "me", "Hello"),
            ("09:21", "in", "Alice Synthetic", "你好"),  # not swallowed by the avatar box beside it
            ("09:32", "in", "Alice Synthetic", "test chat"),
            ("09:32", "out", "me", "how to test?"),
        ])

    def test_every_pass_upscales_the_1x_display(self):
        self.snap()
        for call in self.ocr.call_args_list:
            self.assertIn("--scale", call.args)

    def test_blank_window_is_almost_no_text(self):
        self.ocr.side_effect = lambda *a: {"w": W, "h": H, "lines": FULL[:3], "reds": []}
        with self.assertRaisesRegex(w.OcrError, "almost no text"):
            c.ocr_window("helper", Path("x.png"), W, H)


class XwdTests(unittest.TestCase):
    PIX = [0x112233, 0x445566, 0x778899, 0xAABBCC, 0xDDEEFF, 0x010203]  # 3 x 2

    def test_decode_lsb_and_msb(self):
        for order in (0, 1):
            width, height, rows = png_pixels(c.xwd_to_png(xwd(self.PIX, 3, 2, byte_order=order)))
            self.assertEqual((width, height), (3, 2))
            self.assertEqual(rows[0][0], (0x11, 0x22, 0x33))
            self.assertEqual(rows[1][2], (0x01, 0x02, 0x03))

    def test_decode_24_bpp_rows(self):
        # A container the panel re-creates writes 3-byte pixels in rows padded to 4 x width
        for bpl in (12, 9):
            for order in (0, 1):
                data = xwd(self.PIX, 3, 2, byte_order=order, bpp=24, bpl=bpl)
                width, height, rows = png_pixels(c.xwd_to_png(data))
                self.assertEqual((width, height), (3, 2), (bpl, order))
                self.assertEqual(rows[0], [(0x11, 0x22, 0x33), (0x44, 0x55, 0x66), (0x77, 0x88, 0x99)], (bpl, order))
                self.assertEqual(rows[1][2], (0x01, 0x02, 0x03), (bpl, order))
        _, _, rows = png_pixels(c.xwd_to_png(xwd(self.PIX, 3, 2, bpp=24, bpl=12), crop=(1, 1, 2, 1)))
        self.assertEqual(rows[0], [(0xDD, 0xEE, 0xFF), (0x01, 0x02, 0x03)])

    def test_crop_to_the_window(self):
        width, height, rows = png_pixels(c.xwd_to_png(xwd(self.PIX, 3, 2), crop=(1, 1, 2, 1)))
        self.assertEqual((width, height), (2, 1))
        self.assertEqual(rows[0], [(0xDD, 0xEE, 0xFF), (0x01, 0x02, 0x03)])

    def test_png_size_reads_the_header(self):
        with tempfile.TemporaryDirectory() as tmp:
            p = Path(tmp) / "a.png"
            p.write_bytes(c.xwd_to_png(xwd(self.PIX, 3, 2)))
            self.assertEqual(c.png_size(p), (3, 2))

    def test_rejects_what_it_cannot_decode(self):
        with self.assertRaisesRegex(w.OcrError, "unsupported"):
            c.xwd_to_png(xwd([0] * 6, 3, 2, bpp=16))
        with self.assertRaisesRegex(w.OcrError, "truncated"):
            c.xwd_to_png(xwd(self.PIX, 3, 2)[:-5])
        with self.assertRaisesRegex(w.OcrError, "short read"):
            c.xwd_to_png(b"")


class ContainerTests(unittest.TestCase):
    def test_find_window_picks_the_main_window(self):
        box_ = mock.Mock()
        box_.exec.return_value = ("WINDOW=1 X=0 Y=0 WIDTH=1 HEIGHT=1 SCREEN=0 \n"
                                  "WINDOW=2 X=5 Y=6 WIDTH=1060 HEIGHT=782 SCREEN=0 \n")
        self.assertEqual(c.find_window(box_), {"x": 5, "y": 6, "w": 1060, "h": 782})

    def test_find_window_skips(self):
        box_ = mock.Mock()
        box_.exec.return_value = "WINDOW=3 X=300 Y=200 WIDTH=280 HEIGHT=380 SCREEN=0 \n"
        with self.assertRaisesRegex(c.Skip, "logged out"):
            c.find_window(box_)
        box_.exec.return_value = ""
        with self.assertRaisesRegex(c.Skip, "No WeChat window"):
            c.find_window(box_)

    def ps(self, out, code=0):
        return mock.patch.object(c.subprocess, "run", return_value=mock.Mock(returncode=code, stdout=out, stderr=""))

    def test_find_instance(self):
        two = "woc-wx-a\tgloridust/wechat-on-cloud:1.6.0\nwoc-panel\tgloridust/woc-panel:1.6.0\n"
        with self.ps(two):
            self.assertEqual(c.find_instance("docker").name, "woc-wx-a")
            with self.assertRaisesRegex(c.Skip, "woc-wx-b is not running"):
                c.find_instance("docker", "woc-wx-b")
        with self.ps("woc-panel\tgloridust/woc-panel:1.6.0\n"), self.assertRaisesRegex(c.Skip, "no WeChat container"):
            c.find_instance("docker")
        with self.ps("a\tx/wechat-on-cloud:1\nb\tx/wechat-on-cloud:1\n"), self.assertRaisesRegex(w.OcrError, "pass --instance"):
            c.find_instance("docker")

    def test_desk_speaks_linux_pixels(self):
        box_ = mock.Mock()
        desk = c.ContainerDesk(box_, {"x": 10, "y": 20, "w": W, "h": H})
        desk.click(c.map_x(180), c.map_y(112))
        box_.exec.assert_called_with(["xdotool", "mousemove", "190", "132", "click", "1"])
        desk.scroll(c.map_x(680), c.map_y(400), 130)  # about two wheel clicks, up
        box_.exec.assert_called_with(["xdotool", "mousemove", "690", "420", "click", "--repeat", "2", "--delay", "40", "4"])
        desk.scroll(c.map_x(680), c.map_y(400), -30)
        self.assertEqual(box_.exec.call_args.args[0][-5:], ["--repeat", "1", "--delay", "40", "5"])
        box_.exec.return_value = "X=190 Y=132 SCREEN=0 WINDOW=1\n"
        st = desk.state()
        self.assertAlmostEqual(st["x"], c.map_x(180), delta=0.01)
        self.assertAlmostEqual(st["y"], c.map_y(112), delta=0.01)
        self.assertGreater(st["idle"], 10**6)
        self.assertEqual(desk.front(), w.WECHAT_BUNDLE)
        self.assertEqual(desk.window(), {"x": 0, "y": 0, "w": c.mac_size(W, H)[0], "h": c.mac_size(W, H)[1], "onscreen": True})

    def test_read_ignores_the_mac_console_lock_only_while_reading(self):
        seen = {}

        def fake_auto_read(desk, names, **kw):
            seen["locked"] = w._screen_locked()
            seen["idle_secs"] = kw["idle_secs"]
            return {"chats": [], "stopped": ""}

        real = w._screen_locked
        with mock.patch.object(c, "find_window", return_value={"x": 0, "y": 0, "w": W, "h": H}), \
                mock.patch.object(w, "auto_read", side_effect=fake_auto_read):
            c.read_chats(mock.Mock(), ["Alice Synthetic"], 1, 2)
        self.assertEqual(seen, {"locked": False, "idle_secs": 0})
        self.assertIs(w._screen_locked, real)


class MainTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.dir = Path(tmp.name)
        for target, values in [(w, {"DATA_DIR": self.dir}),
                               (s, {"ALLOWLIST": self.dir / "allowlist.txt", "LOCK": self.dir / "scheduled.lock"})]:
            for name, v in values.items():
                p = mock.patch.object(target, name, v)
                p.start()
                self.addCleanup(p.stop)
        self.docker = self.patch(c, "find_docker", return_value="docker")
        self.instance = self.patch(c, "find_instance", return_value=mock.Mock())

    def patch(self, target, name, **kw):
        p = mock.patch.object(target, name, **kw)
        m = p.start()
        self.addCleanup(p.stop)
        return m

    def run_main(self, *argv):
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code = c.main(list(argv))
        return code, out.getvalue()

    def assertOneLine(self, out, prefix):
        lines = out.strip().splitlines()
        self.assertEqual(len(lines), 1, out)
        self.assertIn(prefix, lines[0])

    def test_snapshot_ok_logs_counts_not_names(self):
        self.patch(c, "snapshot", return_value={"chat_list": [{"chat": "Alice Synthetic"}], "open_chat": {}})
        self.patch(w, "save", return_value={"new": [{"chat": "Alice Synthetic"}]})
        code, out = self.run_main("snapshot")
        self.assertEqual(code, 0)
        self.assertOneLine(out, "ok: container snapshot, 1 chat rows, 1 new or changed")
        self.assertNotIn("Alice", out)

    def test_skips_exit_zero_with_one_line(self):
        for exc in [c.Skip("no WeChat container is running"),
                    c.Skip("WeChat in the container is logged out or on its login window: scan the QR code"),
                    w.OcrError("Window captured but almost no text found: WeChat in the container is loading")]:
            self.patch(c, "snapshot", side_effect=exc)
            code, out = self.run_main("snapshot")
            self.assertEqual(code, 0, exc)
            self.assertOneLine(out, "skip: ")

    def test_container_not_running(self):
        self.instance.side_effect = c.Skip("no WeChat container is running")
        code, out = self.run_main("snapshot")
        self.assertEqual(code, 0)
        self.assertOneLine(out, "skip: no WeChat container is running")

    def test_errors_exit_one(self):
        self.docker.side_effect = w.OcrError("docker CLI not found")
        code, out = self.run_main("snapshot")
        self.assertEqual(code, 1)
        self.assertOneLine(out, "error: docker CLI not found")
        self.docker.side_effect = None
        self.patch(c, "snapshot", side_effect=KeyError("lines"))
        code, out = self.run_main("snapshot")
        self.assertEqual(code, 1)
        self.assertOneLine(out, "error: KeyError")

    def test_overlap_skips(self):
        with open(s.LOCK, "w") as held:
            fcntl.flock(held, fcntl.LOCK_EX)
            code, out = self.run_main("snapshot")
        self.assertEqual(code, 0)
        self.assertOneLine(out, "skip: the previous run is still going")

    def test_read_with_empty_allowlist_skips_without_touching_docker(self):
        code, out = self.run_main("read")
        self.assertEqual(code, 0)
        self.assertOneLine(out, "skip: allowlist is empty")
        self.docker.assert_not_called()

    def test_read_uses_the_allowlist_and_logs_counts(self):
        s.ALLOWLIST.write_text("# comment\nAlice Synthetic\n\n", encoding="utf-8")
        read = self.patch(c, "read_chats", return_value={
            "chats": [{"messages": [1, 2, 3]}], "stopped": ""})
        code, out = self.run_main("read", "--days", "3")
        self.assertEqual(code, 0)
        self.assertEqual(read.call_args.args[1:], (["Alice Synthetic"], 1, 3))
        self.assertOneLine(out, "ok: container read, 1 chats, 3 messages")
        self.assertNotIn("Alice", out)


# Probe. Every window, word and account name below is made up.
MAIN_WIN = {"x": 0, "y": 0, "w": W, "h": H}
LOGIN_WIN = {"x": 390, "y": 200, "w": 280, "h": 380}
HELPER_WIN = {"x": 0, "y": 0, "w": 1, "h": 1}
LOGIN_TEXT = ["Grace Synthetic", "登录", "切换账号", "仅传输文件"]
# The run line worker-center's wechat-login-watch parses (workers/wechat_login_watch.py, LINE and is_logout).
WATCH_LINE = re.compile(r"^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})\s+(ok|skip|error):\s*(.*)$")


def geometry(*wins):
    return "".join(f"WINDOW={i} X={g['x']} Y={g['y']} WIDTH={g['w']} HEIGHT={g['h']} SCREEN=0 \n"
                   for i, g in enumerate(wins, 1))


class ProbeStateTests(unittest.TestCase):
    """The decision, from window geometry and synthetic OCR text per region."""

    def reader(self, by_region):
        asked = []

        def read(g):
            asked.append(dict(g))
            return by_region(g)
        return read, asked

    def test_logged_in_reads_only_the_search_box_band(self):
        read, asked = self.reader(lambda g: ["Q.搜索"])
        self.assertEqual(c.probe_state([HELPER_WIN, MAIN_WIN], read)[0], "logged_in")
        self.assertEqual(asked, [{"x": c.L_LIST, "y": c.L_TITLE_TOP, "w": c.L_PANE - c.L_LIST,
                                  "h": c.L_BODY_TOP - c.L_TITLE_TOP}])  # never the list rows or the open chat

    def test_login_window(self):
        read, asked = self.reader(lambda g: LOGIN_TEXT)
        state, line = c.probe_state([HELPER_WIN, LOGIN_WIN], read)
        self.assertEqual(state, "login_window")
        self.assertIn("logged out", line)
        self.assertEqual(asked, [LOGIN_WIN])
        for text in (["Grace Synthetic", "扫码登录"], ["Log In"], ["请在手机上确认登录"]):
            self.assertEqual(c.probe_state([LOGIN_WIN], lambda g, t=text: t)[0], "login_window", text)

    def test_no_window_takes_no_screenshot(self):
        read, asked = self.reader(lambda g: LOGIN_TEXT)
        for wins in ([], [HELPER_WIN]):
            state, line = c.probe_state(wins, read)
            self.assertEqual(state, "no_window")
            self.assertNotIn("logged out", line)
        self.assertEqual(asked, [])

    def test_a_login_window_over_the_main_window_is_a_logout(self):
        read = lambda g: LOGIN_TEXT if g == LOGIN_WIN else ["Q.搜索"]  # noqa: E731
        self.assertEqual(c.probe_state([MAIN_WIN, LOGIN_WIN], read)[0], "login_window")

    def test_a_small_window_without_login_text_still_counts_by_size(self):
        state, line = c.probe_state([LOGIN_WIN], lambda g: [])
        self.assertEqual(state, "login_window")
        self.assertIn("logged out", line)
        self.assertIn("no login text", line)

    def test_a_small_window_beside_the_logged_in_main_window(self):
        dialog = {"x": 300, "y": 300, "w": 300, "h": 160}
        read = lambda g: ["Saved"] if g == dialog else ["Q.搜索"]  # noqa: E731
        self.assertEqual(c.probe_state([MAIN_WIN, dialog], read)[0], "logged_in")

    def test_main_window_without_search_box_is_unknown_not_a_logout(self):
        state, line = c.probe_state([MAIN_WIN], lambda g: [])
        self.assertEqual(state, "unknown")
        self.assertTrue(line.startswith("skip: "))
        self.assertNotIn("logged out", line)

    def test_lines_fit_the_login_watch(self):
        cases = {"logged_in": ([MAIN_WIN], ["Q.搜索"]), "login_window": ([LOGIN_WIN], LOGIN_TEXT),
                 "no_window": ([], []), "unknown": ([MAIN_WIN], [])}
        for state, (wins, text) in cases.items():
            got, line = c.probe_state(wins, lambda g, t=text: t)
            self.assertEqual(got, state)
            m = WATCH_LINE.match(f"2026-12-11T10:00:00 {line}")
            self.assertIsNotNone(m, line)
            self.assertEqual(m[2] == "skip" and "logged out" in m[3], state == "login_window", line)
            self.assertEqual(m[2] == "ok", state == "logged_in", line)


class ProbeCaptureTests(unittest.TestCase):
    """probe() on a synthetic xwd frame: one screenshot, OCR per region, nothing written."""

    def setUp(self):
        self.box = mock.Mock()
        self.frame = xwd([0x202020] * (W * H), W, H)
        self.ocr_sizes = []

        def fake(helper, png, *args):
            size = c.png_size(Path(png))
            self.ocr_sizes.append(size)
            return {"lines": [box(0, 0, 10, 10, t) for t in self.texts(size)]}

        for name, kw in [("_ocr", {"side_effect": fake}), ("_helper", {"return_value": "helper"})]:
            p = mock.patch.object(c if name == "_ocr" else w, name, **kw)
            p.start()
            self.addCleanup(p.stop)

    def run_probe(self, wins, texts):
        self.texts = texts
        self.box.exec.side_effect = lambda argv, binary=False, timeout=60: self.frame if argv[0] == "xwd" else geometry(*wins)
        return c.probe(self.box)

    def xwd_calls(self):
        return [call for call in self.box.exec.call_args_list if call.args[0][0] == "xwd"]

    def test_logged_in(self):
        state, _ = self.run_probe([HELPER_WIN, MAIN_WIN], lambda size: ["Q.搜索"])
        self.assertEqual(state, "logged_in")
        self.assertEqual(self.ocr_sizes, [(c.L_PANE - c.L_LIST, c.L_BODY_TOP - c.L_TITLE_TOP)])
        self.assertEqual(len(self.xwd_calls()), 1)

    def test_login_window(self):
        state, _ = self.run_probe([MAIN_WIN, LOGIN_WIN], lambda size: LOGIN_TEXT if size == (280, 380) else ["Q.搜索"])
        self.assertEqual(state, "login_window")
        self.assertEqual(self.ocr_sizes, [(280, 380)])
        self.assertEqual(len(self.xwd_calls()), 1)

    def test_no_window(self):
        state, _ = self.run_probe([HELPER_WIN], lambda size: [])
        self.assertEqual(state, "no_window")
        self.assertEqual(self.xwd_calls(), [])
        self.assertEqual(self.ocr_sizes, [])

    def test_several_regions_share_one_screenshot(self):
        dialog = {"x": 300, "y": 300, "w": 300, "h": 160}
        state, _ = self.run_probe([MAIN_WIN, dialog], lambda size: ["Q.搜索"] if size[1] < 100 else [])
        self.assertEqual(state, "logged_in")
        self.assertEqual(len(self.ocr_sizes), 2)
        self.assertEqual(len(self.xwd_calls()), 1)


class ProbeMainTests(unittest.TestCase):
    """probe mode and snapshot --probe: one line to the probe's own log, nothing of the chats anywhere."""

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.dir = Path(tmp.name)
        for target, values in [(w, {"DATA_DIR": self.dir}),
                               (s, {"ALLOWLIST": self.dir / "allowlist.txt", "LOCK": self.dir / "scheduled.lock"})]:
            for name, v in values.items():
                p = mock.patch.object(target, name, v)
                p.start()
                self.addCleanup(p.stop)
        self.patch(c, "find_docker", return_value="docker")
        self.instance = self.patch(c, "find_instance", side_effect=lambda docker, name: mock.Mock(name=name))
        self.probe = self.patch(c, "probe", return_value=("login_window", "skip: WeChat is logged out, its login window is showing"))
        self.save = self.patch(w, "save", return_value={"new": []})
        self.snapshot = self.patch(c, "snapshot", return_value={"chat_list": [{"chat": "Alice Synthetic"}], "open_chat": {}})

    def patch(self, target, name, **kw):
        p = mock.patch.object(target, name, **kw)
        m = p.start()
        self.addCleanup(p.stop)
        return m

    def run_main(self, *argv, env=None):
        out = io.StringIO()
        with contextlib.redirect_stdout(out), mock.patch.dict(c.os.environ, env or {}, clear=False):
            code = c.main(list(argv))
        return code, out.getvalue()

    def log_lines(self, name):
        return (self.dir / f"probe-{name}.log").read_text(encoding="utf-8").splitlines()

    def test_probe_mode_writes_one_line_and_keeps_nothing_else(self):
        code, out = self.run_main("probe", "--instance", "woc-synthetic-b")
        self.assertEqual(code, 0)
        lines = self.log_lines("woc-synthetic-b")
        self.assertEqual(len(lines), 1)
        self.assertTrue(WATCH_LINE.match(lines[0]), lines[0])
        self.assertIn("logged out", lines[0])
        self.assertEqual(out.strip(), lines[0])
        self.assertEqual(self.instance.call_args.args, ("docker", "woc-synthetic-b"))
        self.assertEqual(sorted(p.name for p in self.dir.iterdir()), ["probe-woc-synthetic-b.log", "scheduled.lock"])
        self.save.assert_not_called()
        self.snapshot.assert_not_called()

    def test_probe_appends(self):
        self.run_main("probe", "--instance", "woc-synthetic-b")
        self.probe.return_value = ("logged_in", "ok: logged in, the chat list's search box is showing")
        self.run_main("probe", "--instance", "woc-synthetic-b")
        lines = self.log_lines("woc-synthetic-b")
        self.assertEqual([WATCH_LINE.match(ln)[2] for ln in lines], ["skip", "ok"])

    def test_probe_log_path_from_argument(self):
        log = self.dir / "new" / "elsewhere.log"
        self.run_main("probe", "--instance", "woc-synthetic-b", "--log", str(log))
        self.assertEqual(len(log.read_text(encoding="utf-8").splitlines()), 1)

    def test_a_multi_line_error_is_still_one_line(self):
        self.probe.side_effect = w.OcrError("docker exec xwd failed: first\nsecond\r\nthird")
        code, out = self.run_main("probe", "--instance", "woc-synthetic-b")
        self.assertEqual(code, 1)
        lines = self.log_lines("woc-synthetic-b")
        self.assertEqual(len(lines), 1)
        self.assertTrue(lines[0].endswith("error: docker exec xwd failed: first second third"), lines[0])

    def test_probe_failures_are_one_line(self):
        for exc, outcome, code in [(c.Skip("the WeChat container woc-synthetic-b is not running"), "skip", 0),
                                   (w.OcrError("docker exec xwd failed: boom"), "error", 1),
                                   (KeyError("lines"), "error", 1)]:
            self.probe.side_effect = exc
            got, out = self.run_main("probe", "--instance", "woc-synthetic-b")
            self.assertEqual(got, code, exc)
            self.assertEqual(WATCH_LINE.match(self.log_lines("woc-synthetic-b")[-1])[2], outcome)
            self.assertNotIn("Traceback", out)
        self.assertEqual(len(self.log_lines("woc-synthetic-b")), 3)

    def test_probe_needs_a_container_name(self):
        for argv in (["probe"], ["probe", "--instance", "../x"]):
            with contextlib.redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
                self.run_main(*argv, env={"WECHAT_CONTAINER": ""})
        self.probe.assert_not_called()

    def test_snapshot_then_probe_keeps_launchd_log_to_one_line(self):
        code, out = self.run_main("snapshot", "--instance", "woc-synthetic-a", "--probe", "woc-synthetic-b")
        self.assertEqual(code, 0)
        self.assertEqual(len(out.strip().splitlines()), 1)  # stdout is launchd.log: the capture's line only
        self.assertIn("ok: container snapshot", out)
        self.assertNotIn("logged out", out)
        self.assertEqual(len(self.log_lines("woc-synthetic-b")), 1)
        self.assertFalse((self.dir / "probe-woc-synthetic-a.log").exists())

    def test_probe_list_comes_from_the_environment(self):
        self.run_main("snapshot", env={"WECHAT_PROBE": "woc-synthetic-b, woc-synthetic-c"})
        self.assertEqual(len(self.log_lines("woc-synthetic-b")), 1)
        self.assertEqual(len(self.log_lines("woc-synthetic-c")), 1)
        self.probe.reset_mock()
        self.run_main("snapshot", env={"WECHAT_PROBE": ""})
        self.probe.assert_not_called()
        with contextlib.redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
            self.run_main("snapshot", env={"WECHAT_PROBE": "ok-name,../etc"})

    def test_a_failed_snapshot_still_probes_and_a_failed_probe_keeps_the_snapshot_code(self):
        self.snapshot.side_effect = c.Skip("WeChat in the container is logged out or on its login window")
        self.probe.return_value = ("logged_in", "ok: logged in, the chat list's search box is showing")
        code, out = self.run_main("snapshot", "--probe", "woc-synthetic-b")
        self.assertEqual(code, 0)
        self.assertEqual(WATCH_LINE.match(self.log_lines("woc-synthetic-b")[0])[2], "ok")
        self.snapshot.side_effect = None
        self.probe.side_effect = RuntimeError("boom")
        code, out = self.run_main("snapshot", "--probe", "woc-synthetic-b")
        self.assertEqual(code, 0)
        self.assertEqual(len(out.strip().splitlines()), 1)
        self.assertIn("error: RuntimeError: boom", self.log_lines("woc-synthetic-b")[-1])

    def test_read_mode_does_not_probe(self):
        s.ALLOWLIST.write_text("Alice Synthetic\n", encoding="utf-8")
        self.patch(c, "read_chats", return_value={"chats": [], "stopped": ""})
        self.run_main("read", "--probe", "woc-synthetic-b")
        self.probe.assert_not_called()

    def test_overlap_skips_the_probe_too(self):
        with open(s.LOCK, "w") as held:
            fcntl.flock(held, fcntl.LOCK_EX)
            code, out = self.run_main("probe", "--instance", "woc-synthetic-b")
        self.assertEqual(code, 0)
        self.assertIn("skip: the previous run is still going", out)
        self.probe.assert_not_called()
        self.assertFalse((self.dir / "probe-woc-synthetic-b.log").exists())


class PublicRepoTests(unittest.TestCase):
    def test_no_real_container_name_in_the_package(self):
        # WechatOnCloud names an instance woc-wx-<10 hex digits>; the ones on the Mac Mini live in its plist and
        # in worker-center config, never here (this repo is public).
        real = re.compile(r"woc-wx-[0-9a-f]{10}")
        here = Path(__file__).parent
        files = [p for p in here.rglob("*") if p.is_file() and p.suffix in {".py", ".sh", ".md", ".template", ".swift"}]
        self.assertTrue(files)
        for p in files:
            self.assertIsNone(real.search(p.read_text(encoding="utf-8", errors="replace")), p.name)


if __name__ == "__main__":
    unittest.main()
