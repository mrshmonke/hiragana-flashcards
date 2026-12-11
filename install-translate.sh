#!/bin/bash
# Installs Screen Translate for this user (no sudo needed). Safe to rerun.
#   curl -fsSL https://raw.githubusercontent.com/mrshmonke/hiragana-flashcards/main/install-translate.sh | bash
# Open "Screen Translate" (it stays in the dock) and click New translation, or press
# Super(Windows)+Shift+J anywhere; drag a box around Japanese text,
# and a small box shows romaji, English, grammar, kanji and culture notes beside it.
# Runs offline by default (manga-ocr + FuguMT + JMdict). Nothing from Google.
# GNOME and KDE, Wayland or X11. About 2 GB on disk (mostly the AI models).
set -euo pipefail
UPDATE=0
[ "${1:-}" = "--update" ] && UPDATE=1
HOME_DIR="$HOME/.local/share/jp-screen-translate"
APP="$HOME_DIR/app"
BIN="$HOME_DIR/bin"
VENV="$HOME_DIR/venv"
APP_ID="io.github.mrshmonke.JpScreenTranslate"
TARBALL="https://codeload.github.com/mrshmonke/hiragana-flashcards/tar.gz/refs/heads/main"
CMD="/usr/bin/python3 $APP/jp_screen_translate.py"
mkdir -p "$HOME_DIR" "$BIN" "$HOME/.local/share/applications"

echo "1/5  Downloading the app..."
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
curl -fsSL "$TARBALL" | tar -xz -C "$TMP"
SRC="$(echo "$TMP"/*)/screen-translate"
OLD_REQ="$(cat "$APP/requirements.txt" 2>/dev/null || true)"
rm -rf "$APP.new"
cp -r "$SRC" "$APP.new"
rm -rf "$APP"
mv "$APP.new" "$APP"
chmod +x "$APP/jp_screen_translate.py"

echo "2/5  Checking the desktop parts..."
MISSING=""
/usr/bin/python3 -c 'import gi; gi.require_version("Gtk", "3.0"); from gi.repository import Gtk' 2>/dev/null \
  || MISSING="$MISSING python3-gi gir1.2-gtk-3.0"
/usr/bin/python3 -c 'import gi; gi.require_foreign("cairo")' 2>/dev/null || MISSING="$MISSING python3-gi-cairo"
if [ -n "${WAYLAND_DISPLAY:-}" ] && ! ls /usr/libexec/xdg-desktop-portal* /usr/lib/xdg-desktop-portal* >/dev/null 2>&1; then
  MISSING="$MISSING xdg-desktop-portal-gnome"
fi
if [ -n "$MISSING" ]; then
  echo
  echo "  ************************************************************"
  echo "  One more step is needed. Run this once, then rerun this installer:"
  echo "      sudo apt install$MISSING"
  echo "  ************************************************************"
  echo
else
  echo "     OK"
fi

echo "3/5  Installing the text reader and translator (about 1.5 GB the first time)..."
UV="$(command -v uv || true)"
if [ -z "$UV" ]; then
  UV="$BIN/uv"
  if [ ! -x "$UV" ]; then
    echo "     Downloading the package installer (uv)"
    curl -fsSL "https://github.com/astral-sh/uv/releases/latest/download/uv-$(uname -m)-unknown-linux-gnu.tar.gz" \
      | tar -xz -C "$BIN" --strip-components=1
  fi
fi
if [ ! -x "$VENV/bin/python" ]; then
  "$UV" venv --quiet --python /usr/bin/python3 "$VENV" || "$UV" venv --quiet "$VENV"
fi
if [ "$UPDATE" = 0 ] || [ "$OLD_REQ" != "$(cat "$APP/requirements.txt")" ] || [ ! -f "$HOME_DIR/deps-ok" ]; then
  rm -f "$HOME_DIR/deps-ok"
  # CPU-only PyTorch: a fraction of the size of the default GPU build, and fast enough for this.
  "$UV" pip install --python "$VENV/bin/python" --index-url https://download.pytorch.org/whl/cpu torch
  "$UV" pip install --python "$VENV/bin/python" -r "$APP/requirements.txt"
  touch "$HOME_DIR/deps-ok"
fi

echo "4/5  Downloading the offline models..."
if ! "$VENV/bin/python" "$APP/engine.py" --download; then
  echo "     Model download didn't finish. The app retries on first use; or rerun this installer."
fi

echo "5/5  Adding it to your app launcher and keyboard shortcut..."
cat > "$HOME/.local/share/applications/jp-screen-translate.desktop" <<DEOF
[Desktop Entry]
Type=Application
Name=Screen Translate
GenericName=Japanese screen translator
Comment=Drag a box around Japanese text on screen to get romaji, English, grammar, kanji and culture notes
Exec=$CMD
Icon=$APP/icon.png
StartupWMClass=$APP_ID
Terminal=false
Categories=Education;Languages;Utility;
Keywords=japanese;translate;ocr;anime;romaji;kanji;
Actions=capture;settings;

[Desktop Action capture]
Name=New translation
Exec=$CMD --capture

[Desktop Action settings]
Name=Settings
Exec=$CMD --settings
DEOF
update-desktop-database "$HOME/.local/share/applications" >/dev/null 2>&1 || true

DESK="${XDG_CURRENT_DESKTOP:-}"
SHORTCUT=""
# GNOME (and Ubuntu's default desktop): a custom shortcut, Super+Shift+J. Left alone if it exists.
KB_SCHEMA="org.gnome.settings-daemon.plugins.media-keys"
KB_PATH="/org/gnome/settings-daemon/plugins/media-keys/custom-keybindings/jp-screen-translate/"
if command -v gsettings >/dev/null && gsettings list-schemas 2>/dev/null | grep -qx "$KB_SCHEMA"; then
  LIST="$(gsettings get $KB_SCHEMA custom-keybindings)"
  if ! echo "$LIST" | grep -q "$KB_PATH"; then
    if [ "$LIST" = "@as []" ] || [ "$LIST" = "[]" ]; then NEW="['$KB_PATH']"; else NEW="${LIST%]}, '$KB_PATH']"; fi
    gsettings set $KB_SCHEMA custom-keybindings "$NEW"
    gsettings set $KB_SCHEMA.custom-keybinding:$KB_PATH binding '<Super><Shift>j'
  fi
  gsettings set $KB_SCHEMA.custom-keybinding:$KB_PATH name 'Screen Translate'
  gsettings set $KB_SCHEMA.custom-keybinding:$KB_PATH command "$CMD --capture"
  SHORTCUT="$(gsettings get $KB_SCHEMA.custom-keybinding:$KB_PATH binding | tr -d \' \
    | sed -e 's/<Super>/Super+/; s/<Shift>/Shift+/; s/<Control>/Ctrl+/; s/<Primary>/Ctrl+/; s/<Alt>/Alt+/' | tr a-z A-Z | sed 's/SUPER/Super/; s/SHIFT/Shift/; s/CTRL/Ctrl/; s/ALT/Alt/')"
fi
# KDE Plasma: global shortcut for the launcher (takes effect after logging out and back in).
if echo "$DESK" | grep -qi kde; then
  KW="$(command -v kwriteconfig6 || command -v kwriteconfig5 || true)"
  if [ -n "$KW" ] && ! grep -q "jp-screen-translate.desktop" "$HOME/.config/kglobalshortcutsrc" 2>/dev/null; then
    "$KW" --file kglobalshortcutsrc --group services --group jp-screen-translate.desktop --key capture "Meta+Shift+J"
    SHORTCUT="Meta+Shift+J (after you log out and back in)"
  fi
fi

# Close a copy that's still running from before, so the next launch uses the new files.
if [ "$UPDATE" = 0 ]; then
  pkill -f "jp-screen-translate/app/jp_screen_translate.py" 2>/dev/null || true
  pkill -f "jp-screen-translate/app/engine.py" 2>/dev/null || true
fi

echo
if [ "$UPDATE" = 1 ]; then
  echo "Updated. The new version starts next time Screen Translate opens."
  exit 0
fi
echo "Installed."
if [ -n "$SHORTCUT" ]; then
  echo "Open \"Screen Translate\" from the app launcher (right-click its dock icon > Pin to Dash to keep it there)"
  echo "and click New translation, or press $SHORTCUT anywhere. Then drag a box around Japanese text."
else
  echo "Open \"Screen Translate\" from the app launcher and click New translation, then drag a box around Japanese text."
  echo "Tip: give it a keyboard shortcut in your desktop's keyboard settings; the command is:"
  echo "    $CMD --capture"
fi
echo "The first time, your desktop may ask to allow screenshots: choose Allow."
if [ -n "$MISSING" ]; then
  echo
  echo "Before it will work, run:  sudo apt install$MISSING"
fi
