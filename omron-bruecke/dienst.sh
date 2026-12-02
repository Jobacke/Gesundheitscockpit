#!/bin/bash
# Steuert den macOS-Hintergrunddienst (LaunchAgent) der Omron-Mac-Brücke.
# Aufruf: sh ~/Gesundheitscockpit/omron-bruecke/dienst.sh <installieren|start|stop|neustart|status|log|sync|deinstallieren>
set -e

ORDNER="$(cd "$(dirname "$0")" && pwd)"
DATEN="$HOME/.omron-bruecke"
VENV_PY="$DATEN/venv/bin/python"
LABEL="de.vjbackhaus.omron-bruecke"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
UID_NUM="$(id -u)"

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
    <string>$VENV_PY</string>
    <string>$ORDNER/bruecke.py</string>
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
  installieren|start)
    [ -x "$VENV_PY" ] || { echo "✗ Bitte zuerst installieren.sh ausführen."; exit 1; }
    plist_schreiben
    launchctl bootout "gui/$UID_NUM/$LABEL" 2>/dev/null || true
    launchctl bootstrap "gui/$UID_NUM" "$PLIST"
    launchctl kickstart -k "gui/$UID_NUM/$LABEL" 2>/dev/null || true
    sleep 1
    echo "✓ Hintergrunddienst $LABEL läuft (startet automatisch bei jeder Anmeldung)."
    ;;
  stop)
    launchctl bootout "gui/$UID_NUM/$LABEL" 2>/dev/null || true
    echo "✓ Hintergrunddienst $LABEL gestoppt."
    ;;
  neustart)
    launchctl bootout "gui/$UID_NUM/$LABEL" 2>/dev/null || true
    plist_schreiben
    launchctl bootstrap "gui/$UID_NUM" "$PLIST"
    echo "✓ Hintergrunddienst $LABEL neu gestartet."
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
    # Dienst kurz pausieren, damit Bluetooth nicht blockiert ist, einmal syncen, wieder starten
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
    rm -f "$PLIST"
    echo "✓ LaunchAgent entfernt. Einstellungen in $DATEN bleiben erhalten."
    ;;
  *)
    echo "Aufruf: sh $0 {installieren|start|stop|neustart|status|log|sync|deinstallieren}"
    exit 1
    ;;
esac
