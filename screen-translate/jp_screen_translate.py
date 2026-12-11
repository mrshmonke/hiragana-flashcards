#!/usr/bin/python3
"""Screen Translate: drag a box around Japanese text anywhere on screen and get
romaji, English, grammar, kanji and culture notes in a small box next to it.

Open it (app launcher or the keyboard shortcut) -> the screen freezes -> drag a
rectangle -> the result box appears beside it. Esc cancels / closes.

GNOME and KDE, Wayland or X11. The window code runs through XWayland so it can place
the result box next to your selection; the screenshot comes from the desktop's
screenshot portal. OCR and translation run in engine.py (offline by default).
"""
import json
import os
import subprocess
import sys
import tempfile
import threading
import time
import urllib.request

APP_VERSION = 8
APP_ID = "io.github.mrshmonke.JpScreenTranslate"
DESKTOP_ID = "jp-screen-translate"  # jp-screen-translate.desktop: the id the screenshot portal knows us by
REPO_RAW = "https://raw.githubusercontent.com/mrshmonke/hiragana-flashcards/main"

# Draw through XWayland: native Wayland apps can't put a window at a chosen spot,
# and the result box has to sit next to the text you selected.
if os.environ.get("WAYLAND_DISPLAY") and os.environ.get("DISPLAY") and not os.environ.get("JPST_NATIVE_WAYLAND"):
    os.environ["GDK_BACKEND"] = "x11"

import gi  # noqa: E402
gi.require_version("Gtk", "3.0")
gi.require_version("Gdk", "3.0")
gi.require_version("GdkPixbuf", "2.0")
from gi.repository import Gdk, GdkPixbuf, Gio, GLib, Gtk, Pango  # noqa: E402

HERE = os.path.dirname(os.path.abspath(__file__))
HOME = os.environ.get("JPST_HOME", os.path.expanduser("~/.local/share/jp-screen-translate"))
VENV_PY = os.path.join(HOME, "venv", "bin", "python")
ENGINE = os.path.join(HERE, "engine.py")
CONFIG_DIR = os.path.join(os.environ.get("XDG_CONFIG_HOME", os.path.expanduser("~/.config")), "jp-screen-translate")
CONFIG = os.path.join(CONFIG_DIR, "settings.json")
IDLE_QUIT_SECONDS = 30 * 60
HISTORY_MAX = 50
HISTORY_V = 1
BOX_W = 420
TABS = [("romaji", "Romaji"), ("english", "English"), ("grammar", "Grammar"), ("kanji", "Kanji"), ("culture", "Culture")]

CSS = b"""
.jpst-box { border: 1px solid alpha(@theme_fg_color, 0.25); }
.jpst-head { padding: 6px 8px 2px 10px; }
.jpst-jp { font-size: 17px; }
.jpst-big { font-size: 20px; }
.jpst-romaji { font-size: 16px; }
.jpst-dim { opacity: 0.65; font-size: 12px; }
.jpst-reading { font-size: 14px; opacity: 0.8; }
.jpst-section { font-weight: bold; font-size: 11px; opacity: 0.7; }
.jpst-chip { padding: 2px 6px; min-height: 0; }
.jpst-kanji-big { font-size: 44px; }
.jpst-new { font-size: 16px; padding: 10px; }
.jpst-tool { padding: 0 4px; min-height: 0; min-width: 0; }
.jpst-switch button { padding: 2px 9px; min-height: 0; min-width: 0; font-size: 12px; }
"""


def load_settings():
    try:
        with open(CONFIG) as f:
            return json.load(f)
    except Exception:
        return {}


def save_settings(s):
    os.makedirs(CONFIG_DIR, exist_ok=True)
    tmp = CONFIG + ".tmp"
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as f:
        json.dump(s, f, indent=1)
    os.replace(tmp, CONFIG)


def label(text="", css=None, wrap=True, select=False, xalign=0.0):
    lb = Gtk.Label(label=text, xalign=xalign)
    lb.set_line_wrap(wrap)
    lb.set_line_wrap_mode(Pango.WrapMode.WORD_CHAR)
    lb.set_max_width_chars(46)
    lb.set_selectable(select)
    if select:
        lb.set_can_focus(False)
    for c in (css or "").split():
        lb.get_style_context().add_class(c)
    return lb


def grade_text(g):
    try:
        g = int(g)
    except (TypeError, ValueError):
        return ""
    if 1 <= g <= 6:
        return "school grade %d" % g
    return {8: "everyday (secondary school)", 9: "name kanji", 10: "name kanji"}.get(g, "")


def clear(box):
    for ch in box.get_children():
        box.remove(ch)


# ------------------------------------------------------------------ engine
class Engine:
    """The OCR/translation worker (engine.py in the private venv), JSON lines."""

    def __init__(self, on_status):
        self.proc = None
        self.next_id = 1
        self.pending = {}
        self.on_status = on_status
        self.lock = threading.Lock()

    def start(self):
        if self.proc and self.proc.poll() is None:
            return
        py = VENV_PY if os.path.exists(VENV_PY) else None
        if py is None:
            self.on_status("The translator isn't installed yet. Rerun the installer.", error=True)
            return
        self.proc = subprocess.Popen([py, "-u", ENGINE], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                     stderr=open(os.path.join(HOME, "engine.log"), "a"), text=True, bufsize=1)
        threading.Thread(target=self._read, args=(self.proc,), daemon=True).start()
        self.call({"cmd": "warmup"}, lambda r: None)

    def _read(self, proc):
        for line in proc.stdout:
            try:
                msg = json.loads(line)
            except ValueError:
                continue
            GLib.idle_add(self._dispatch, msg)
        GLib.idle_add(self._died, proc)

    def _dispatch(self, msg):
        if msg.get("event") == "status":
            self.on_status(msg.get("text", ""))
            return False
        cb = self.pending.pop(msg.get("id"), None)
        if cb:
            cb(msg)
        return False

    def _died(self, proc):
        if proc is not self.proc:
            return False
        for cb in list(self.pending.values()):
            cb({"ok": False, "error": "The translator stopped unexpectedly (see %s)." % os.path.join(HOME, "engine.log")})
        self.pending.clear()
        self.proc = None
        return False

    def call(self, req, cb):
        self.start()
        if not self.proc:
            cb({"ok": False, "error": "The translator isn't installed. Rerun the installer."})
            return
        with self.lock:
            req["id"] = self.next_id
            self.next_id += 1
        self.pending[req["id"]] = cb
        try:
            self.proc.stdin.write(json.dumps(req, ensure_ascii=False) + "\n")
            self.proc.stdin.flush()
        except (BrokenPipeError, OSError):
            self.pending.pop(req["id"], None)
            cb({"ok": False, "error": "The translator stopped. Try again."})

    def stop(self):
        if self.proc and self.proc.poll() is None:
            try:
                self.proc.stdin.write('{"cmd": "quit"}\n')
                self.proc.stdin.flush()
                self.proc.wait(2)
            except Exception:
                self.proc.kill()


# ------------------------------------------------------------------ screenshots
def log(msg):
    try:
        with open(os.path.join(HOME, "app.log"), "a") as f:
            f.write("%s %s\n" % (time.strftime("%Y-%m-%d %H:%M:%S"), msg))
    except OSError:
        pass


def looks_blank(pb):
    """True for an all-black (or single-colour) grab: what you get from the X root window
    on Wayland, or from some NVIDIA setups on X11."""
    try:
        data = pb.get_pixels()
        n = len(data)
        step = max(1, n // 4000)
        sample = data[::step]
        return max(sample) - min(sample) < 12
    except Exception:
        return False


def portal_app_id():
    """The app id xdg-desktop-portal gives this (unsandboxed) process: taken from the systemd
    scope the desktop started us in, e.g. app-gnome-jp\\x2dscreen\\x2dtranslate-1234.scope."""
    try:
        with open("/proc/self/cgroup") as f:
            unit = f.read().strip().splitlines()[-1].rsplit("/", 1)[-1]
    except OSError:
        return ""
    for suffix in (".scope", ".service"):
        if unit.endswith(suffix):
            unit = unit[:-len(suffix)]
            break
    else:
        return ""
    if not unit.startswith("app-"):
        return ""
    parts = unit[4:].split("@")[0].split("-")
    if len(parts) >= 2 and parts[-1].isdigit():
        parts = parts[:-1]
    if len(parts) == 2:
        parts = parts[1:]  # drop the launcher name ("gnome", "flatpak"...)
    if len(parts) != 1:
        return ""
    return parts[0].replace("\\x2d", "-").replace("\\x2e", ".")


def grant_screenshot_permission(app_id):
    """Record "yes" for this app in the portal's screenshot permission table: the same entry
    GNOME writes when you press Allow. GNOME only shows that Allow dialog for the focused
    app, and this app hides its windows before taking the screenshot, so it never shows."""
    if app_id != DESKTOP_ID:
        log("not granting screenshot permission to %r (not this app's id)" % app_id)
        return False
    try:
        bus = Gio.bus_get_sync(Gio.BusType.SESSION, None)
        bus.call_sync("org.freedesktop.impl.portal.PermissionStore", "/org/freedesktop/impl/portal/PermissionStore",
                      "org.freedesktop.impl.portal.PermissionStore", "SetPermission",
                      GLib.Variant("(sbssas)", ("screenshot", True, "screenshot", app_id, ["yes"])),
                      None, Gio.DBusCallFlags.NONE, 5000, None)
        log("granted screenshot permission to app id %r" % app_id)
        return True
    except Exception as e:
        log("couldn't grant screenshot permission to %r: %s" % (app_id, e))
        return False


class Screenshot:
    """Grabs the whole desktop. Calls done(pixbuf, error_text).

    Tries, in order, until one gives a real (not black) image:
    the screenshot portal (GNOME/KDE, Wayland and X11), gnome-screenshot, spectacle,
    grim, and the X11 root window (X11 sessions only)."""

    def __init__(self, done):
        self.done = done
        self.sub = None
        self.bus = None
        self.notes = []
        wayland = bool(os.environ.get("WAYLAND_DISPLAY")) or os.environ.get("XDG_SESSION_TYPE") == "wayland"
        self.methods = ["portal", "gnome-screenshot", "spectacle", "grim"]
        if not wayland:
            self.methods.insert(0, "x11")  # quickest when it works
            self.methods.append("x11-again")

    def take(self):
        if os.environ.get("JPST_TEST_SCREENSHOT"):
            return self._use_file(os.environ["JPST_TEST_SCREENSHOT"], "test", delete=False)
        log("screenshot: session=%s wayland=%s desktop=%s app_id=%r" % (
            os.environ.get("XDG_SESSION_TYPE"), bool(os.environ.get("WAYLAND_DISPLAY")),
            os.environ.get("XDG_CURRENT_DESKTOP"), portal_app_id()))
        self._next()

    def _next(self):
        if not self.methods:
            log("screenshot failed: " + "; ".join(self.notes))
            return self.done(None, "Couldn't take a screenshot (%s). Send this to Claude, along with "
                                   "~/.local/share/jp-screen-translate/app.log." % "; ".join(self.notes))
        m = self.methods.pop(0)
        if m == "portal":
            return self._portal()
        if m.startswith("x11"):
            return self._x11()
        tmp = os.path.join(tempfile.gettempdir(), "jpst-shot-%d.png" % os.getpid())
        cmd = {"gnome-screenshot": ["gnome-screenshot", "-f", tmp],
               "spectacle": ["spectacle", "-b", "-n", "-f", "-o", tmp],
               "grim": ["grim", tmp]}[m]
        try:
            if os.path.exists(tmp):
                os.remove(tmp)
            r = subprocess.run(cmd, timeout=15, capture_output=True)
            if r.returncode == 0 and os.path.exists(tmp):
                return self._use_file(tmp, m, delete=True)
            self.notes.append("%s exit %s" % (m, r.returncode))
        except FileNotFoundError:
            pass  # not installed: skip quietly
        except Exception as e:
            self.notes.append("%s: %s" % (m, e))
        GLib.idle_add(self._next)

    def _accept(self, pb, how):
        if pb is None:
            self.notes.append("%s: no image" % how)
            return GLib.idle_add(self._next)
        if looks_blank(pb):
            self.notes.append("%s: black image" % how)
            return GLib.idle_add(self._next)
        log("screenshot ok via %s (%dx%d)" % (how, pb.get_width(), pb.get_height()))
        self.done(pb, None)

    def _x11(self):
        pb = None
        try:
            root = Gdk.get_default_root_window()
            pb = Gdk.pixbuf_get_from_window(root, 0, 0, root.get_width(), root.get_height())
        except Exception as e:
            self.notes.append("x11: %s" % e)
        self._accept(pb, "x11")

    def _portal(self):
        try:
            bus = Gio.bus_get_sync(Gio.BusType.SESSION, None)
            token = "jpst%d" % int(time.time() * 1000)
            sender = bus.get_unique_name()[1:].replace(".", "_")
            path = "/org/freedesktop/portal/desktop/request/%s/%s" % (sender, token)
            self.bus = bus
            self.sub = bus.signal_subscribe(None, "org.freedesktop.portal.Request", "Response", path, None,
                                            Gio.DBusSignalFlags.NONE, self._on_response)
            opts = {"handle_token": GLib.Variant("s", token), "interactive": GLib.Variant("b", False)}
            bus.call("org.freedesktop.portal.Desktop", "/org/freedesktop/portal/desktop",
                     "org.freedesktop.portal.Screenshot", "Screenshot",
                     GLib.Variant("(sa{sv})", ("", opts)), GLib.VariantType("(o)"),
                     Gio.DBusCallFlags.NONE, 30000, None, self._on_called)
            self.portal_timer = GLib.timeout_add_seconds(40, self._portal_timeout)
        except Exception as e:
            self.notes.append("portal: %s" % e)
            GLib.idle_add(self._next)

    def _portal_timeout(self):
        self.portal_timer = None
        if self.sub is not None:
            self._unsub()
            self.notes.append("portal: no answer")
            self._next()
        return False

    def _on_called(self, bus, res):
        try:
            bus.call_finish(res)
        except Exception as e:
            self._unsub()
            self.notes.append("portal: %s" % e)
            self._next()

    def _unsub(self):
        if self.sub is not None:
            self.bus.signal_unsubscribe(self.sub)
            self.sub = None
        if getattr(self, "portal_timer", None):
            GLib.source_remove(self.portal_timer)
            self.portal_timer = None

    def _on_response(self, bus, sender, path, iface, signal, params):
        if self.sub is None:
            return
        self._unsub()
        code, results = params.unpack()
        if code == 0 and results.get("uri"):
            self._use_file(Gio.File.new_for_uri(results["uri"]).get_path(), "portal", delete=True)
        elif code == 1:
            log("portal: denied by user/desktop")
            self.done(None, "The desktop didn't allow the screenshot. If a permission prompt appeared, choose Allow.")
        elif code == 2 and not getattr(self, "granted", False) and grant_screenshot_permission(portal_app_id()):
            self.granted = True
            self.methods.insert(0, "portal")  # try again now that it's allowed
            self._next()
        else:
            self.notes.append("portal answered %s (app id %r)" % (code, portal_app_id()))
            self._next()

    def _use_file(self, path, how, delete):
        pb = None
        try:
            pb = GdkPixbuf.Pixbuf.new_from_file(path)
        except Exception as e:
            self.notes.append("%s: unreadable file (%s)" % (how, e))
        # The portal saves a file (GNOME puts it in Pictures). It's ours and only just made: remove it.
        if delete:
            try:
                if time.time() - os.path.getmtime(path) < 60:
                    os.remove(path)
            except OSError:
                pass
        if how == "test":
            return self.done(pb, None)
        self._accept(pb, how)


# ------------------------------------------------------------------ selection overlay
class Overlay(Gtk.Window):
    """Frozen screenshot over the whole desktop; drag a rectangle on it."""

    def __init__(self, pixbuf, on_done, preset=None):
        super().__init__(type=Gtk.WindowType.POPUP)
        self.pb = pixbuf
        self.on_done = on_done
        screen = Gdk.Screen.get_default()
        self.W, self.H = screen.get_width(), screen.get_height()
        self.sx = pixbuf.get_width() / float(self.W)
        self.sy = pixbuf.get_height() / float(self.H)
        self.scaled = pixbuf.scale_simple(self.W, self.H, GdkPixbuf.InterpType.BILINEAR) \
            if (self.W, self.H) != (pixbuf.get_width(), pixbuf.get_height()) else pixbuf
        self.start = self.cur = None
        self.move(0, 0)
        self.set_default_size(self.W, self.H)
        self.set_app_paintable(True)
        da = Gtk.DrawingArea()
        da.connect("draw", self._draw)
        # Input is handled on the window itself: with the pointer grabbed, events arrive there.
        self.add_events(Gdk.EventMask.BUTTON_PRESS_MASK | Gdk.EventMask.BUTTON_RELEASE_MASK |
                        Gdk.EventMask.POINTER_MOTION_MASK | Gdk.EventMask.KEY_PRESS_MASK)
        self.connect("button-press-event", self._press)
        self.connect("button-release-event", self._release)
        self.connect("motion-notify-event", self._motion)
        self.connect("key-press-event", self._key)
        self.da = da
        self.add(da)
        self.show_all()
        GLib.idle_add(self._grab)

    def _grab(self):
        win = self.get_window()
        if not win:
            return False
        cursor = Gdk.Cursor.new_for_display(win.get_display(), Gdk.CursorType.CROSSHAIR)
        seat = win.get_display().get_default_seat()
        for _ in range(20):
            if seat.grab(win, Gdk.SeatCapabilities.ALL, True, cursor, None, None, None) == Gdk.GrabStatus.SUCCESS:
                break
            time.sleep(0.03)
        return False

    def _rect(self):
        if not self.start or not self.cur:
            return None
        x0, y0 = self.start
        x1, y1 = self.cur
        return min(x0, x1), min(y0, y1), abs(x1 - x0), abs(y1 - y0)

    def _draw(self, w, cr):
        Gdk.cairo_set_source_pixbuf(cr, self.scaled, 0, 0)
        cr.paint()
        r = self._rect()
        cr.set_source_rgba(0, 0, 0, 0.38)
        if r and r[2] > 0 and r[3] > 0:
            x, y, rw, rh = r
            cr.rectangle(0, 0, self.W, y)
            cr.rectangle(0, y + rh, self.W, self.H - y - rh)
            cr.rectangle(0, y, x, rh)
            cr.rectangle(x + rw, y, self.W - x - rw, rh)
            cr.fill()
            cr.set_source_rgba(0.35, 0.7, 1.0, 1)
            cr.set_line_width(2)
            cr.rectangle(x + 0.5, y + 0.5, rw, rh)
            cr.stroke()
        else:
            cr.paint()
            # hint, centred near the top of the screen under the pointer's monitor
            hint = "Drag a box around Japanese text   ·   Esc to cancel"
            cr.select_font_face("Sans")
            cr.set_font_size(16)
            ext = cr.text_extents(hint)
            mon = Gdk.Display.get_default().get_monitor_at_point(*(self.cur or (self.W // 2, 40)))
            g = mon.get_geometry() if mon else Gdk.Rectangle()
            mx = g.x + (g.width - ext.width) / 2 if mon else (self.W - ext.width) / 2
            my = (g.y if mon else 0) + 80
            cr.set_source_rgba(0, 0, 0, 0.7)
            cr.rectangle(mx - 14, my - 24, ext.width + 28, 36)
            cr.fill()
            cr.set_source_rgba(1, 1, 1, 1)
            cr.move_to(mx, my)
            cr.show_text(hint)
        return False

    def _press(self, w, ev):
        if ev.button == 3:
            return self._finish(None)
        self.start = self.cur = (ev.x, ev.y)
        self.da.queue_draw()

    def _motion(self, w, ev):
        self.cur = (ev.x, ev.y)
        self.da.queue_draw()

    def _release(self, w, ev):
        if not self.start:
            return
        self.cur = (ev.x, ev.y)
        r = self._rect()
        self._finish(r if r and r[2] >= 8 and r[3] >= 8 else None)

    def _key(self, w, ev):
        if ev.keyval == Gdk.KEY_Escape:
            self._finish(None)

    def _finish(self, rect):
        try:
            self.get_window().get_display().get_default_seat().ungrab()
        except Exception:
            pass
        self.destroy()
        self.on_done(rect, self.pb, self.sx, self.sy)


def crop_to_file(pb, rect, sx, sy):
    x, y, w, h = rect
    px, py = int(round(x * sx)), int(round(y * sy))
    pw = max(1, min(int(round(w * sx)), pb.get_width() - px))
    ph = max(1, min(int(round(h * sy)), pb.get_height() - py))
    sub = pb.new_subpixbuf(px, py, pw, ph)
    fd, path = tempfile.mkstemp(prefix="jpst-", suffix=".png")
    os.close(fd)
    sub.savev(path, "png", [], [])
    return path


# ------------------------------------------------------------------ result box
class ResultBox(Gtk.Window):
    def __init__(self, app, rect):
        super().__init__(application=app, title="Screen Translate")
        self.app = app
        self.rect = rect
        self.result = None
        self.set_decorated(False)
        self.set_keep_above(True)
        self.set_skip_taskbar_hint(True)
        self.set_type_hint(Gdk.WindowTypeHint.UTILITY)
        self.set_default_size(BOX_W, -1)
        self.set_resizable(True)
        self.get_style_context().add_class("jpst-box")
        self.connect("key-press-event", self._key)

        outer = Gtk.Box(orientation=Gtk.Orientation.VERTICAL)
        self.add(outer)

        # header: drag handle + tools
        head_ev = Gtk.EventBox()
        head_ev.connect("button-press-event", self._drag)
        head = Gtk.Box(spacing=4)
        head.get_style_context().add_class("jpst-head")
        head_ev.add(head)
        self.jp = label("", "jpst-jp", select=True)
        self.jp.set_hexpand(True)
        self.jp.set_max_width_chars(16)
        head.pack_start(self.jp, True, True, 0)
        for icon, tip, fn in (("view-refresh-symbolic", "Read this spot again", self._again),
                              ("edit-copy-symbolic", "Copy Japanese and English", self._copy),
                              ("list-add-symbolic", "Translate something else", lambda *_: app.capture()),
                              ("emblem-system-symbolic", "Settings", lambda *_: app.show_settings()),
                              ("window-close-symbolic", "Close (Esc)", lambda *_: self.destroy())):
            b = Gtk.Button.new_from_icon_name(icon, Gtk.IconSize.MENU)
            b.set_relief(Gtk.ReliefStyle.NONE)
            b.set_tooltip_text(tip)
            b.set_valign(Gtk.Align.START)
            b.get_style_context().add_class("jpst-tool")
            b.connect("clicked", fn)
            head.pack_start(b, False, False, 0)
        outer.pack_start(head_ev, False, False, 0)

        self.stack = Gtk.Stack()
        self.stack.set_transition_type(Gtk.StackTransitionType.NONE)
        self.stack.set_vhomogeneous(False)
        self.stack.set_hhomogeneous(True)
        # tab row (own buttons: the stock switcher is too wide for a small box)
        self.switcher = Gtk.Box()
        self.switcher.get_style_context().add_class("linked")
        self.switcher.get_style_context().add_class("jpst-switch")
        self.switcher.set_halign(Gtk.Align.CENTER)
        self.switcher.set_margin_top(4)
        self.tab_buttons = {}
        group = None
        for key, title in TABS:
            tb = Gtk.RadioButton.new_with_label_from_widget(group, title)
            group = group or tb
            tb.set_mode(False)  # draw as a toggle button, not a radio dot
            tb.connect("toggled", self._tab_toggled, key)
            self.switcher.pack_start(tb, False, False, 0)
            self.tab_buttons[key] = tb
        outer.pack_start(self.switcher, False, False, 0)
        outer.pack_start(self.stack, True, True, 0)

        self.pages = {}
        for key, title in TABS:
            sc = Gtk.ScrolledWindow()
            sc.set_policy(Gtk.PolicyType.NEVER, Gtk.PolicyType.AUTOMATIC)
            sc.set_propagate_natural_height(True)
            sc.set_max_content_height(340)
            box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=6)
            box.set_border_width(10)
            sc.add(box)
            self.stack.add_titled(sc, key, title)
            self.pages[key] = box

        self.status = label("Reading the text...", "jpst-dim")
        self.status.set_margin_start(10)
        self.status.set_margin_end(10)
        self.status.set_margin_bottom(6)
        outer.pack_end(self.status, False, False, 0)
        self.spinner_page()

    # -- placement and moving
    def place(self):
        screen = Gdk.Screen.get_default()
        sw, sh = screen.get_width(), screen.get_height()
        x, y, w, h = self.rect
        bw, bh = BOX_W, 330
        mon = Gdk.Display.get_default().get_monitor_at_point(int(x + w / 2), int(y + h / 2))
        g = mon.get_geometry() if mon else None
        left, top = (g.x, g.y) if g else (0, 0)
        right, bottom = (g.x + g.width, g.y + g.height) if g else (sw, sh)
        if x + w + 12 + bw <= right:
            bx, by = x + w + 12, y
        elif x - 12 - bw >= left:
            bx, by = x - 12 - bw, y
        elif y + h + 12 + bh <= bottom:
            bx, by = x, y + h + 12
        else:
            bx, by = x, max(top, y - bh - 12)
        bx = max(left, min(bx, right - bw))
        by = max(top, min(by, bottom - bh))
        self.move(int(bx), int(by))

    def _drag(self, w, ev):
        if ev.button == 1:
            self.begin_move_drag(ev.button, int(ev.x_root), int(ev.y_root), ev.time)
        return False

    def _key(self, w, ev):
        if ev.keyval == Gdk.KEY_Escape:
            self.destroy()
            return True
        return False

    # -- states
    def spinner_page(self):
        for key, box in self.pages.items():
            clear(box)
            sp = Gtk.Spinner()
            sp.start()
            box.pack_start(sp, False, False, 10)
            box.show_all()

    def set_status(self, text):
        self.status.set_text(text)
        self.status.set_visible(bool(text))

    def show_error(self, text):
        self.set_status("")
        for box in self.pages.values():
            clear(box)
            box.pack_start(label(text, select=True), False, False, 0)
            box.show_all()

    def show_result(self, r):
        self.result = r
        self.set_status("")
        if not r.get("jp"):
            return self.show_error("No Japanese text found in that box. Try a tighter box around the text.")
        self.jp.set_text(r["jp"])
        p = self.pages

        clear(p["romaji"])
        p["romaji"].pack_start(label(r["romaji"], "jpst-romaji", select=True), False, False, 0)
        p["romaji"].pack_start(label(r["reading"], "jpst-reading", select=True), False, False, 0)

        clear(p["english"])
        p["english"].pack_start(label(r["en"], "jpst-romaji", select=True), False, False, 0)
        eng = {"offline": "Offline translator", "claude": "Claude", "deepl": "DeepL"}.get(r.get("engine"), "")
        p["english"].pack_start(label("%s. Machine translation: check the Grammar tab for what each word means." % eng,
                                      "jpst-dim"), False, False, 0)

        self._grammar_page(r)
        self._kanji_page(r)
        self._culture_page(r)
        for box in p.values():
            box.show_all()
        self.select_tab(load_settings().get("first_tab", "romaji"))
        self.fit()

    def _tab_toggled(self, button, key):
        if button.get_active():
            self.stack.set_visible_child_name(key)
            GLib.idle_add(self.fit)

    def select_tab(self, key):
        if key not in self.tab_buttons:
            key = "romaji"
        self.tab_buttons[key].set_active(True)
        self.stack.set_visible_child_name(key)

    def fit(self):
        """Size the box to the open tab (grows for long text, up to a scroll limit)."""
        _, nat_h = self.get_child().get_preferred_height_for_width(BOX_W)
        self.resize(self.get_size()[0] if self.get_realized() else BOX_W, max(120, nat_h))
        return False

    def _chips(self, items, on_click):
        fb = Gtk.FlowBox()
        fb.set_selection_mode(Gtk.SelectionMode.NONE)
        fb.set_max_children_per_line(12)
        fb.set_row_spacing(2)
        fb.set_column_spacing(2)
        for text, sub, data in items:
            b = Gtk.Button()
            b.set_relief(Gtk.ReliefStyle.NONE)
            b.get_style_context().add_class("jpst-chip")
            v = Gtk.Box(orientation=Gtk.Orientation.VERTICAL)
            v.pack_start(label(text, "jpst-jp", wrap=False, xalign=0.5), False, False, 0)
            if sub:
                v.pack_start(label(sub, "jpst-dim", wrap=False, xalign=0.5), False, False, 0)
            b.add(v)
            b.connect("clicked", lambda _b, d=data: on_click(d))
            fb.add(b)
        return fb

    def _grammar_page(self, r):
        box = self.pages["grammar"]
        clear(box)
        toks = [t for t in r["tokens"] if not t.get("punct")]
        box.pack_start(label("Click a word:", "jpst-dim"), False, False, 0)
        detail = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=3)

        def show(t):
            clear(detail)
            head = t["surface"] + ("  (%s)" % t["reading"] if t["reading"] != t["surface"] else "")
            detail.pack_start(label(head, "jpst-big", select=True), False, False, 0)
            detail.pack_start(label("%s  ·  %s" % (t["romaji"], t["pos"]), "jpst-dim"), False, False, 0)
            if t.get("lemma") and t["lemma"] != t["surface"]:
                detail.pack_start(label("Dictionary form: %s" % t["lemma"] +
                                        (" (this is the %s)" % t["form"] if t.get("form") else ""),
                                        select=True), False, False, 0)
            if t.get("meaning"):
                senses = t["meaning"]
                detail.pack_start(label("Meaning here: " + senses[0], "jpst-romaji", select=True),
                                  False, False, 0)
                if len(senses) > 1:
                    detail.pack_start(label("Other meanings:", "jpst-dim"), False, False, 0)
                    for i, s in enumerate(senses[1:], 2):
                        detail.pack_start(label("%d. %s" % (i, s), select=True), False, False, 0)
            if t.get("note"):
                detail.pack_start(label(t["note"], select=True), False, False, 0)
            if not (t.get("meaning") or t.get("note")):
                detail.pack_start(label("No dictionary entry (may be a name or an OCR slip).", "jpst-dim"),
                                  False, False, 0)
            detail.show_all()

        box.pack_start(self._chips([(t["surface"], t["romaji"], t) for t in toks], show), False, False, 0)
        box.pack_start(Gtk.Separator(), False, False, 2)
        box.pack_start(detail, False, False, 0)
        self._claude_button(box, "grammar", "Explain the whole sentence with Claude")
        if toks:
            first = next((t for t in toks if t.get("meaning") or t.get("note")), toks[0])
            show(first)

    def _kanji_page(self, r):
        box = self.pages["kanji"]
        clear(box)
        if not r["kanji"]:
            box.pack_start(label("No kanji here, it's all kana.", "jpst-dim"), False, False, 0)
            return
        detail = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=3)
        cache = {}

        def render(ch, info):
            clear(detail)
            if not info:
                detail.pack_start(label("%s: not in the kanji dictionary." % ch), False, False, 0)
                detail.show_all()
                return
            top = Gtk.Box(spacing=12)
            top.pack_start(label(ch, "jpst-kanji-big", wrap=False, select=True), False, False, 0)
            meta = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=2)
            meta.pack_start(label(", ".join(info["meanings"]) or "?", "jpst-romaji"), False, False, 0)
            bits = ["%s strokes" % info["strokes"] if info.get("strokes") else "",
                    grade_text(info.get("grade")),
                    "JLPT %s" % info["jlpt"] if info.get("jlpt") else ""]
            meta.pack_start(label("  ·  ".join(b for b in bits if b), "jpst-dim"), False, False, 0)
            top.pack_start(meta, True, True, 0)
            detail.pack_start(top, False, False, 0)
            from_romaji = self.app.romaji
            if info["on"]:
                detail.pack_start(label("On (Chinese) reading: " + ", ".join(
                    "%s (%s)" % (o, from_romaji(o)) for o in info["on"]), select=True), False, False, 0)
            if info["kun"]:
                detail.pack_start(label("Kun (Japanese) reading: " + ", ".join(
                    "%s (%s)" % (k, from_romaji(k.replace(".", "").replace("-", ""))) for k in info["kun"]),
                    select=True), False, False, 0)
            here = [t for t in r["tokens"] if ch in t["surface"]]
            if here:
                t = here[0]
                detail.pack_start(label("Here: %s (%s) %s" % (t["surface"], t["reading"],
                                                             ("= " + t["meaning"][0]) if t.get("meaning") else ""),
                                        select=True), False, False, 0)
            if info.get("words"):
                detail.pack_start(label("Common words", "jpst-section"), False, False, 2)
                for wd in info["words"]:
                    detail.pack_start(label("%s (%s, %s) %s" % (wd["word"], wd["reading"], from_romaji(wd["reading"]),
                                                               wd["meaning"]), select=True), False, False, 0)
            detail.show_all()

        def show(ch):
            if ch in cache:
                return render(ch, cache[ch])
            clear(detail)
            detail.pack_start(label("Looking up %s..." % ch, "jpst-dim"), False, False, 0)
            detail.show_all()

            def got(msg):
                cache[ch] = msg.get("info") if msg.get("ok") else None
                if self.get_window():
                    render(ch, cache[ch])
            self.app.engine.call({"cmd": "kanji", "char": ch}, got)

        box.pack_start(self._chips([(c, "", c) for c in r["kanji"]], show), False, False, 0)
        box.pack_start(Gtk.Separator(), False, False, 2)
        box.pack_start(detail, False, False, 0)
        show(r["kanji"][0])

    def _culture_page(self, r):
        box = self.pages["culture"]
        clear(box)
        if r["culture"]:
            for n in r["culture"]:
                box.pack_start(label("• " + n, select=True), False, False, 0)
        else:
            box.pack_start(label("Nothing special flagged: everyday, neutral language.", "jpst-dim"), False, False, 0)
        self._claude_button(box, "culture", "Ask Claude about the context")

    def _claude_button(self, box, kind, text):
        s = load_settings()
        if not (s.get("claude_api_key") or os.environ.get("ANTHROPIC_API_KEY")):
            return
        out = label("", select=True)
        b = Gtk.Button(label=text)
        b.set_halign(Gtk.Align.START)

        def go(_b):
            b.set_sensitive(False)
            out.set_text("Asking Claude...")

            def got(msg):
                out.set_text(msg["text"] if msg.get("ok") else msg.get("error", "Failed"))
                b.set_sensitive(True)
            self.app.engine.call({"cmd": "ask", "kind": kind, "text": self.result["jp"]}, got)
        b.connect("clicked", go)
        box.pack_start(b, False, False, 4)
        box.pack_start(out, False, False, 0)

    # -- actions
    def _copy(self, *_):
        if not self.result:
            return
        cb = Gtk.Clipboard.get(Gdk.SELECTION_CLIPBOARD)
        cb.set_text("%s\n%s\n%s" % (self.result["jp"], self.result["romaji"], self.result["en"]), -1)
        self.set_status("Copied.")

    def _again(self, *_):
        self.app.recapture(self)


# ------------------------------------------------------------------ settings
class SettingsDialog(Gtk.Dialog):
    def __init__(self, app):
        super().__init__(title="Screen Translate settings", application=app)
        self.set_default_size(440, -1)
        self.set_keep_above(True)
        self.add_button("Close", Gtk.ResponseType.CLOSE)
        s = load_settings()
        area = self.get_content_area()
        area.set_spacing(8)
        area.set_border_width(12)

        area.pack_start(label("English translation by", "jpst-section"), False, False, 0)
        self.radios = {}
        group = None
        for key, text in (("offline", "Offline translator (free, private, rougher)"),
                          ("claude", "Claude, with your own Anthropic API key (best, paid per use)"),
                          ("deepl", "DeepL, with your own API key (free tier available)")):
            rb = Gtk.RadioButton.new_with_label_from_widget(group, text)
            group = group or rb
            rb.set_active(s.get("engine", "offline") == key)
            self.radios[key] = rb
            area.pack_start(rb, False, False, 0)

        grid = Gtk.Grid(column_spacing=8, row_spacing=6)
        self.claude = Gtk.Entry(text=s.get("claude_api_key", ""), visibility=False, hexpand=True)
        self.claude.set_placeholder_text("sk-ant-...")
        self.deepl = Gtk.Entry(text=s.get("deepl_api_key", ""), visibility=False, hexpand=True)
        grid.attach(label("Claude API key"), 0, 0, 1, 1)
        grid.attach(self.claude, 1, 0, 1, 1)
        grid.attach(label("DeepL API key"), 0, 1, 1, 1)
        grid.attach(self.deepl, 1, 1, 1, 1)
        area.pack_start(grid, False, False, 4)
        area.pack_start(label("A Claude key also adds \"Explain with Claude\" buttons on the Grammar and Culture "
                              "tabs. Keys stay in ~/.config/jp-screen-translate (only you can read it). The "
                              "text you select goes to Claude or DeepL only when that engine is chosen or a "
                              "Claude button is pressed.", "jpst-dim"), False, False, 0)

        area.pack_start(label("Open the box on", "jpst-section"), False, False, 4)
        self.first = Gtk.ComboBoxText()
        for key, title in TABS:
            self.first.append(key, title)
        self.first.set_active_id(s.get("first_tab", "romaji"))
        area.pack_start(self.first, False, False, 0)

        area.pack_start(label("Shortcut: Windows+Shift+J (Super) starts a new translation (set by the installer; change it in "
                              "Settings > Keyboard > Custom Shortcuts on GNOME, or System Settings > Shortcuts "
                              "on KDE).", "jpst-dim"), False, False, 6)
        area.pack_start(label("Version %d" % APP_VERSION, "jpst-dim"), False, False, 0)
        self.connect("response", self._save)
        self.show_all()

    def _save(self, *_):
        s = load_settings()
        s["engine"] = next(k for k, rb in self.radios.items() if rb.get_active())
        s["claude_api_key"] = self.claude.get_text().strip()
        s["deepl_api_key"] = self.deepl.get_text().strip()
        s["first_tab"] = self.first.get_active_id() or "romaji"
        save_settings(s)
        self.destroy()


# ------------------------------------------------------------------ main window
class MainWindow(Gtk.ApplicationWindow):
    """The small window that lives in the dock: New translation + recent translations."""

    def __init__(self, app):
        super().__init__(application=app, title="Screen Translate")
        self.app = app
        self.set_default_size(360, 440)
        if os.path.exists(os.path.join(HERE, "icon.png")):
            self.set_icon_from_file(os.path.join(HERE, "icon.png"))
        hb = Gtk.HeaderBar(title="Screen Translate", show_close_button=True)
        gear = Gtk.Button.new_from_icon_name("emblem-system-symbolic", Gtk.IconSize.BUTTON)
        gear.set_tooltip_text("Settings")
        gear.connect("clicked", lambda *_: app.show_settings())
        hb.pack_end(gear)
        self.set_titlebar(hb)

        v = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=8)
        v.set_border_width(12)
        self.add(v)
        new = Gtk.Button(label="New translation")
        new.get_style_context().add_class("suggested-action")
        new.get_style_context().add_class("jpst-new")
        new.connect("clicked", lambda *_: app.capture())
        v.pack_start(new, False, False, 0)
        v.pack_start(label("Then drag a box around Japanese text. Shortcut from anywhere: Windows+Shift+J.",
                           "jpst-dim", xalign=0.5), False, False, 0)
        self.status = label("", "jpst-dim", xalign=0.5)
        v.pack_start(self.status, False, False, 0)

        v.pack_start(label("Recent", "jpst-section"), False, False, 4)
        sc = Gtk.ScrolledWindow()
        sc.set_policy(Gtk.PolicyType.NEVER, Gtk.PolicyType.AUTOMATIC)
        sc.set_vexpand(True)
        self.list = Gtk.ListBox()
        self.list.set_selection_mode(Gtk.SelectionMode.NONE)
        self.list.set_activate_on_single_click(True)
        self.list.connect("row-activated", self._open)
        ph = label("Nothing yet.", "jpst-dim", xalign=0.5)
        ph.show()
        self.list.set_placeholder(ph)
        sc.add(self.list)
        v.pack_start(sc, True, True, 0)
        self.refresh()

    def refresh(self):
        clear(self.list)
        for i, r in enumerate(self.app.history):
            row = Gtk.ListBoxRow()
            row.idx = i
            b = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=1)
            b.set_border_width(6)
            b.pack_start(label(r.get("jp", ""), "jpst-jp"), False, False, 0)
            b.pack_start(label(r.get("en", ""), "jpst-dim"), False, False, 0)
            row.add(b)
            self.list.add(row)
        self.list.show_all()

    def _open(self, lb, row):
        r = self.app.history[row.idx]
        x, y = self.get_position()
        w, h = self.get_size()
        box = self.app.new_box((x, y, w, min(h, 200)))
        box.show_result(r)


# ------------------------------------------------------------------ app
class App(Gtk.Application):
    def __init__(self):
        super().__init__(application_id=APP_ID, flags=Gio.ApplicationFlags.HANDLES_COMMAND_LINE)
        self.engine = Engine(self._engine_status)
        self.busy = False
        self.idle_timer = None
        self.boxes = []
        self.last_status = ""
        self.main = None
        self.history = self._load_history()

    def do_startup(self):
        Gtk.Application.do_startup(self)
        prov = Gtk.CssProvider()
        prov.load_from_data(CSS)
        Gtk.StyleContext.add_provider_for_screen(Gdk.Screen.get_default(), prov,
                                                 Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION)
        self.hold()  # stay resident between captures so the models stay loaded
        self.engine.start()
        threading.Thread(target=self._check_update, daemon=True).start()
        sys.path.insert(0, HERE)
        from romaji import kana_to_romaji
        self.romaji = kana_to_romaji

    def do_command_line(self, cl):
        args = cl.get_arguments()[1:]
        if "--settings" in args:
            self.show_settings()
        elif "--quit" in args:
            self.quit()
        elif "--capture" in args:
            self.capture()
        else:
            self.show_main()
        return 0

    def show_main(self):
        if self.main is None:
            self.main = MainWindow(self)
            self.main.connect("destroy", self._main_closed)
            self.main.show_all()
        self.main.present()

    def _main_closed(self, *_):
        # Closing the main window closes the app (and any open result boxes).
        self.main = None
        self.quit()

    # -- recent translations (kept between runs)
    def _load_history(self):
        try:
            with open(os.path.join(HOME, "history.json")) as f:
                # entries saved before the translator fix (no "v") had garbage English: drop them
                return [h for h in json.load(f) if h.get("v", 0) >= HISTORY_V][:HISTORY_MAX]
        except Exception:
            return []

    def _add_history(self, r):
        self.history = [h for h in self.history if h.get("jp") != r.get("jp")]
        entry = {k: v for k, v in r.items() if k not in ("id", "ok")}
        entry["v"] = HISTORY_V
        self.history.insert(0, entry)
        del self.history[HISTORY_MAX:]
        try:
            os.makedirs(HOME, exist_ok=True)
            with open(os.path.join(HOME, "history.json"), "w") as f:
                json.dump(self.history, f, ensure_ascii=False)
        except OSError:
            pass
        if self.main:
            self.main.refresh()

    def do_shutdown(self):
        self.engine.stop()
        Gtk.Application.do_shutdown(self)

    # -- idle quit (frees the ~1.5 GB the models use)
    def _touch(self):
        if self.idle_timer:
            GLib.source_remove(self.idle_timer)
        self.idle_timer = GLib.timeout_add_seconds(IDLE_QUIT_SECONDS, self._idle_quit)

    def _idle_quit(self):
        self.idle_timer = None
        if self.main is None and not self.get_windows() and not self.busy:
            self.quit()
        else:
            self._touch()
        return False

    def _engine_status(self, text, error=False):
        self.last_status = text
        for b in self.boxes:
            if b.result is None:
                if error:
                    b.show_error(text)
                else:
                    b.set_status("" if text == "Ready" else text)

    # -- capture flow
    def _hide_boxes(self):
        for b in self.boxes:
            b.hide()
        if self.main:
            self.main.hide()

    def _show_boxes(self, skip=None):
        if self.main:
            self.main.show()
        for b in self.boxes:
            if b is not skip:
                b.show()

    def capture(self):
        if self.busy:
            return
        try:
            gi.require_foreign("cairo")
        except ImportError:
            return self._message("One system package is missing, so the selection screen can't be drawn. "
                                 "Run this in a Terminal, then reopen Screen Translate:\n\n"
                                 "sudo apt install python3-gi-cairo")
        self.busy = True
        self._touch()
        self._hide_boxes()
        GLib.timeout_add(180, lambda: Screenshot(self._got_shot).take() and False)

    def _got_shot(self, pb, err):
        if err:
            self.busy = False
            self._show_boxes()
            return self._message(err)
        Overlay(pb, self._selected)

    def _selected(self, rect, pb, sx, sy):
        self.busy = False
        self._show_boxes()
        if not rect:
            return
        path = crop_to_file(pb, rect, sx, sy)
        box = self.new_box(rect)
        box.set_status(self.last_status if self.last_status and self.last_status != "Ready" else "Reading the text...")
        self._run(box, path)

    def new_box(self, rect):
        box = ResultBox(self, rect)
        box.connect("destroy", self._box_closed)
        self.boxes.append(box)
        box.place()
        box.show_all()
        box.fit()
        box.present()
        return box

    def recapture(self, box):
        if self.busy:
            return
        self.busy = True
        self._hide_boxes()

        def got(pb, err):
            self.busy = False
            self._show_boxes()
            if err:
                return box.show_error(err)
            screen = Gdk.Screen.get_default()
            sx = pb.get_width() / float(screen.get_width())
            sy = pb.get_height() / float(screen.get_height())
            box.result = None
            box.spinner_page()
            box.set_status("Reading the text...")
            self._run(box, crop_to_file(pb, box.rect, sx, sy))
        GLib.timeout_add(180, lambda: Screenshot(got).take() and False)

    def _run(self, box, path):
        def done(msg):
            try:
                os.remove(path)
            except OSError:
                pass
            if box not in self.boxes:
                return
            if msg.get("ok"):
                box.show_result(msg)
                if msg.get("jp"):
                    self._add_history(msg)
            else:
                box.show_error(msg.get("error", "Something went wrong."))
        self.engine.call({"cmd": "translate", "image": path}, done)

    def _box_closed(self, box):
        if box in self.boxes:
            self.boxes.remove(box)
        self._touch()

    def _message(self, text):
        d = Gtk.MessageDialog(message_type=Gtk.MessageType.WARNING, buttons=Gtk.ButtonsType.OK, text=text)
        d.set_keep_above(True)
        d.connect("response", lambda d, r: d.destroy())
        d.show()
        self.add_window(d)

    def show_settings(self):
        SettingsDialog(self).present()

    # -- self update: rerun the installer quietly when the repo has a newer version
    def _check_update(self):
        stamp = os.path.join(HOME, "last-update-check")
        try:
            if time.time() - os.path.getmtime(stamp) < 6 * 3600:
                return
        except OSError:
            pass
        try:
            open(stamp, "w").close()
            with urllib.request.urlopen(REPO_RAW + "/screen-translate/jp_screen_translate.py", timeout=10) as r:
                src = r.read().decode("utf-8", "replace")
            import re
            m = re.search(r"^APP_VERSION = (\d+)", src, re.M)
            if not m or int(m.group(1)) <= APP_VERSION:
                return
            with urllib.request.urlopen(REPO_RAW + "/install-translate.sh", timeout=20) as r:
                script = r.read()
            subprocess.run(["bash", "-s", "--", "--update"], input=script, timeout=1800,
                           stdout=open(os.path.join(HOME, "update.log"), "wb"), stderr=subprocess.STDOUT)
            # The new files take effect next time the app starts (it quits after 30 idle minutes).
        except Exception:
            pass


def run_in_own_scope():
    """Start under a systemd scope named for this app, however it was launched (app grid,
    keyboard shortcut, terminal), so the screenshot portal always sees the same app id.
    Returns True if a copy now runs in that scope and this process should just exit."""
    if os.environ.get("JPST_IN_SCOPE") or portal_app_id() == DESKTOP_ID:
        return False
    sr = "/usr/bin/systemd-run"
    if not os.path.exists(sr):
        return False
    try:  # already running? then this launch only passes its arguments along: no scope needed
        bus = Gio.bus_get_sync(Gio.BusType.SESSION, None)
        owned = bus.call_sync("org.freedesktop.DBus", "/org/freedesktop/DBus", "org.freedesktop.DBus",
                              "NameHasOwner", GLib.Variant("(s)", (APP_ID,)), GLib.VariantType("(b)"),
                              Gio.DBusCallFlags.NONE, 2000, None).unpack()[0]
        if owned:
            return False
    except Exception:
        return False
    env = dict(os.environ, JPST_IN_SCOPE="1")
    unit = "app-%s-%d.scope" % (DESKTOP_ID.replace("-", "\\x2d"), os.getpid())
    try:
        child = subprocess.Popen([sr, "--user", "--scope", "--quiet", "--collect", "--unit=" + unit,
                                  sys.executable, os.path.abspath(__file__)] + sys.argv[1:], env=env)
        code = child.wait(timeout=2)
    except subprocess.TimeoutExpired:
        return True  # it's up and running
    except OSError:
        return False
    if code == 0:
        return True
    log("systemd-run failed (%s); running without our own scope" % code)
    return False


def main():
    if "--version" in sys.argv:
        print(APP_VERSION)
        return 0
    if run_in_own_scope():
        return 0
    GLib.set_prgname(APP_ID)
    return App().run(sys.argv)


if __name__ == "__main__":
    sys.exit(main())
