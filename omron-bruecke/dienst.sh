#!/bin/bash
# Steuert den macOS-Hintergrunddienst (OmronBruecke.app + LaunchAgent).
# Aufruf: sh ~/Gesundheitscockpit/omron-bruecke/dienst.sh <installieren|start|stop|neustart|status|log|sync|koppeln|url|deinstallieren>
set -e

ORDNER="$(cd "$(dirname "$0")" && pwd)"
REPO="$(cd "$ORDNER/.." && pwd)"
DATEN="$HOME/.omron-bruecke"
VENV_PY="$DATEN/venv/bin/python"
APP="$DATEN/OmronBruecke.app"
APP_BIN="$APP/Contents/MacOS/OmronBruecke"
LABEL="de.vjbackhaus.omron-bruecke"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
UID_NUM="$(id -u)"

app_bauen() {
  [ -x "$VENV_PY" ] || { echo "✗ Bitte zuerst installieren.sh ausführen."; exit 1; }
  local BASE_PREFIX SITE_PATH FW_DIR HEADERS
  BASE_PREFIX="$("$VENV_PY" -c 'import sys; print(sys.base_prefix)')"
  SITE_PATH="$("$VENV_PY" -c 'import bleak, os; print(os.path.dirname(os.path.dirname(bleak.__file__)))')"
  FW_DIR="$(cd "$BASE_PREFIX/../../.." && pwd)"
  HEADERS="$BASE_PREFIX/Headers"
  if [ ! -d "$HEADERS" ]; then
    HEADERS="$("$VENV_PY" -c 'import sysconfig; print(sysconfig.get_path("include"))')"
  fi

  mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"
  cat > "$APP/Contents/Info.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleIdentifier</key>
  <string>$LABEL</string>
  <key>CFBundleName</key>
  <string>OmronBruecke</string>
  <key>CFBundleDisplayName</key>
  <string>Omron-Brücke</string>
  <key>CFBundleExecutable</key>
  <string>OmronBruecke</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleVersion</key>
  <string>2.0.2</string>
  <key>CFBundleShortVersionString</key>
  <string>2.0.2</string>
  <key>LSUIElement</key>
  <true/>
  <key>NSBluetoothAlwaysUsageDescription</key>
  <string>Die Omron-Brücke liest Blutdruckwerte vom Omron X7 per Bluetooth für das Gesundheitscockpit aus.</string>
</dict>
</plist>
EOF

  if [ -d "$FW_DIR/Python3.framework" ]; then
    clang -O2 "$ORDNER/launcher.c" \
      -I"$HEADERS" \
      -F"$FW_DIR" -framework Python3 \
      -Wl,-rpath,"$FW_DIR" \
      -DOMRON_SCRIPT_PATH="\"$ORDNER/bruecke.py\"" \
      -DOMRON_SITE_PATH="\"$SITE_PATH\"" \
      -DOMRON_MODULE_DIR="\"$ORDNER\"" \
      -DOMRON_PYTHON_HOME="\"$BASE_PREFIX\"" \
      -o "$APP_BIN"
  else
    # Fallback für Homebrew-Python (libpython3.x)
    local PY_LIB PY_LIBDIR
    PY_LIBDIR="$("$VENV_PY" -c 'import sysconfig; print(sysconfig.get_config_var("LIBDIR") or "")')"
    PY_LIB="$("$VENV_PY" -c 'import sysconfig; print((sysconfig.get_config_var("LDLIBRARY") or "").replace("lib","").split(".")[0])')"
    clang -O2 "$ORDNER/launcher.c" \
      -I"$HEADERS" \
      -L"$PY_LIBDIR" -l"$PY_LIB" \
      -Wl,-rpath,"$PY_LIBDIR" \
      -DOMRON_SCRIPT_PATH="\"$ORDNER/bruecke.py\"" \
      -DOMRON_SITE_PATH="\"$SITE_PATH\"" \
      -DOMRON_MODULE_DIR="\"$ORDNER\"" \
      -DOMRON_PYTHON_HOME="\"$BASE_PREFIX\"" \
      -o "$APP_BIN"
  fi
  chmod +x "$APP_BIN"
  codesign --force --deep --sign - "$APP" >/dev/null 2>&1
  echo "✓ Signiertes macOS-Bundle gebaut: $APP"
}

plist_schreiben() {
  mkdir -p "$HOME/Library/LaunchAgents" "$DATEN"
  cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>$LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>$APP_BIN</string>
    <string>daemon</string>
  </array>
  <key>WorkingDirectory</key>
  <string>$ORDNER</string>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>10</integer>
  <key>LimitLoadToSessionType</key>
  <string>Aqua</string>
  <key>StandardOutPath</key>
  <string>$DATEN/launchd.out.log</string>
  <key>StandardErrorPath</key>
  <string>$DATEN/launchd.err.log</string>
</dict>
</plist>
EOF
}

case "${1:-status}" in
  app-bauen)
    app_bauen
    ;;
  installieren|start)
    [ -x "$VENV_PY" ] || { echo "✗ Bitte zuerst installieren.sh ausführen."; exit 1; }
    [ -x "$APP_BIN" ] || app_bauen
    plist_schreiben
    launchctl bootout "gui/$UID_NUM/$LABEL" 2>/dev/null || true
    pkill -f "$APP_BIN" 2>/dev/null || true
    sleep 1
    launchctl bootstrap "gui/$UID_NUM" "$PLIST"
    sleep 2
    if tail -n 3 "$DATEN/daemon.log" 2>/dev/null | grep -q "BLE is not authorized"; then
      echo "ℹ macOS braucht einmalig die Bluetooth-Freigabe für „Omron-Brücke“."
      echo "  Öffne OmronBruecke.app → bitte im macOS-Dialog auf „Erlauben“ klicken …"
      launchctl bootout "gui/$UID_NUM/$LABEL" 2>/dev/null || true
      sleep 1
      open -a "$APP"
      sleep 4
      pkill -f "$APP_BIN" 2>/dev/null || true
      sleep 1
      launchctl bootstrap "gui/$UID_NUM" "$PLIST"
    fi
    echo "✓ Hintergrunddienst $LABEL läuft (startet automatisch bei jeder Anmeldung)."
    ;;
  stop)
    launchctl bootout "gui/$UID_NUM/$LABEL" 2>/dev/null || true
    pkill -f "$APP_BIN" 2>/dev/null || true
    echo "✓ Hintergrunddienst $LABEL gestoppt."
    ;;
  neustart)
    launchctl bootout "gui/$UID_NUM/$LABEL" 2>/dev/null || true
    pkill -f "$APP_BIN" 2>/dev/null || true
    for _ in 1 2 3 4 5 6 7 8; do
      launchctl print "gui/$UID_NUM/$LABEL" >/dev/null 2>&1 || break
      sleep 1
    done
    if [ ! -x "$APP_BIN" ] || [ "$ORDNER/launcher.c" -nt "$APP_BIN" ]; then
      app_bauen
    fi
    plist_schreiben
    launchctl bootstrap "gui/$UID_NUM" "$PLIST"
    echo "✓ Hintergrunddienst $LABEL neu gestartet."
    ;;
  url)
    echo "Füge die Web-App-URL aus Apps Script ein (endet auf /exec – ?key=… wird automatisch ergänzt, falls schon bekannt):"
    read -r NEUE_URL
    case "$NEUE_URL" in
      https://script.google.com/macros/s/*/dev*)
        echo "✗ Das ist die Test-URL (/dev). Bitte in Apps Script unter „Bereitstellen → Bereitstellungen verwalten → Web-App → URL“ auf Kopieren klicken (endet auf /exec)!"
        exit 1;;
      https://script.google.com/macros/s/*/exec*) ;;
      *)
        echo "✗ Ungültiges Format. Erwartet: https://script.google.com/macros/s/…/exec"
        exit 1;;
    esac
    URL="$NEUE_URL" "$VENV_PY" -c '
import json, os, urllib.parse, urllib.request
pfad = os.path.expanduser("~/.omron-bruecke/einstellungen.json")
e = json.load(open(pfad)) if os.path.exists(pfad) else {}
neu = os.environ["URL"].strip()
if "key=" not in neu:
    alt = e.get("url", "")
    qs = urllib.parse.parse_qs(urllib.parse.urlparse(alt).query)
    key = (qs.get("key") or [""])[0]
    if not key:
        raise SystemExit("✗ Kein gespeicherter key gefunden – bitte ?key=DEIN_SCHLUESSEL anhängen.")
    neu = neu + ("&" if "?" in neu else "?") + "key=" + key
    print("✓ Gespeicherter Schlüssel (?key=…) automatisch angehängt.")
e["url"] = neu
json.dump(e, open(pfad, "w"), indent=2, ensure_ascii=False)
os.chmod(pfad, 0o600)
with urllib.request.urlopen(neu, timeout=15) as r:
    body = r.read().decode("utf-8", errors="replace").strip()
    print("✓ Live-Test Empfänger:", body[:120])
'
    echo "✓ Empfänger-URL gespeichert."
    "$VENV_PY" "$REPO/kurzbefehle/blutdruck_kurzbefehl_bauen.py"
    sh "$0" neustart
    ;;
  koppeln)
    WAS_RUNNING=0
    if launchctl print "gui/$UID_NUM/$LABEL" >/dev/null 2>&1; then
      WAS_RUNNING=1
      launchctl bootout "gui/$UID_NUM/$LABEL" 2>/dev/null || true
      sleep 1
    fi
    "$VENV_PY" "$ORDNER/bruecke.py" koppeln
    RC=$?
    if [ "$WAS_RUNNING" -eq 1 ]; then
      launchctl bootstrap "gui/$UID_NUM" "$PLIST" 2>/dev/null || true
    fi
    exit $RC
    ;;
  status)
    "$VENV_PY" "$ORDNER/bruecke.py" status 2>/dev/null || true
    echo
    if launchctl print "gui/$UID_NUM/$LABEL" >/dev/null 2>&1; then
      echo "  LaunchAgent:    ✓ aktiv ($LABEL)"
    else
      echo "  LaunchAgent:    ✗ nicht aktiv (starten mit: sh $0 start)"
    fi
    if [ -f "$DATEN/daemon.log" ]; then
      echo
      echo "Letzte Protokollzeilen:"
      tail -n 10 "$DATEN/daemon.log"
    fi
    ;;
  log)
    [ -f "$DATEN/daemon.log" ] && tail -f "$DATEN/daemon.log" || echo "Noch kein Protokoll vorhanden ($DATEN/daemon.log)."
    ;;
  sync)
    WAS_RUNNING=0
    if launchctl print "gui/$UID_NUM/$LABEL" >/dev/null 2>&1; then
      WAS_RUNNING=1
      launchctl bootout "gui/$UID_NUM/$LABEL" 2>/dev/null || true
      sleep 1
    fi
    "$VENV_PY" "$ORDNER/bruecke.py" sync "${@:2}"
    RC=$?
    if [ "$WAS_RUNNING" -eq 1 ]; then
      launchctl bootstrap "gui/$UID_NUM" "$PLIST" 2>/dev/null || true
    fi
    exit $RC
    ;;
  deinstallieren)
    launchctl bootout "gui/$UID_NUM/$LABEL" 2>/dev/null || true
    pkill -f "$APP_BIN" 2>/dev/null || true
    rm -f "$PLIST"
    rm -rf "$APP"
    echo "✓ LaunchAgent und OmronBruecke.app entfernt. Einstellungen in $DATEN bleiben erhalten."
    ;;
  *)
    echo "Aufruf: sh $0 {installieren|start|stop|neustart|status|log|sync|koppeln|url|deinstallieren}"
    exit 1
    ;;
esac
