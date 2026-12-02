#!/bin/bash
# Omron-Mac-Brücke – Komplette Einrichtung in einem Schritt
# 1) Richtet eine eigene Python-Umgebung mit bleak ein (~/.omron-bruecke/venv)
# 2) Speichert die Empfänger-URL (nur lokal auf diesem Mac, niemals im öffentlichen Repo)
# 3) Koppelt das Omron X7 einmalig per Bluetooth mit dem Mac und testet das Auslesen
# 4) Richtet den automatischen macOS-Hintergrunddienst (LaunchAgent) ein
# 5) Baut & signiert den iPhone-Kurzbefehl „Blutdruck nach Health.shortcut“ (für Apple Health)
set -e

ORDNER="$(cd "$(dirname "$0")" && pwd)"
REPO="$(cd "$ORDNER/.." && pwd)"
DATEN="$HOME/.omron-bruecke"
mkdir -p "$DATEN" "$ORDNER/protokoll"
chmod 700 "$DATEN"

echo "============================================================"
echo "  Omron-Mac-Brücke · Einrichtung für das Gesundheitscockpit"
echo "============================================================"
echo

echo "▶ 1/6 Python suchen …"
PY=""
for p in /opt/homebrew/bin/python3 /usr/local/bin/python3 /usr/bin/python3; do
  if [ -x "$p" ] && "$p" -c 'import sys; sys.exit(0 if sys.version_info >= (3, 9) else 1)' 2>/dev/null; then
    PY="$p"
    break
  fi
done
if [ -z "$PY" ]; then
  echo "✗ Kein Python 3.9+ gefunden. Bitte einmal  xcode-select --install  ausführen und neu starten."
  exit 1
fi
echo "  ✓ $PY ($("$PY" --version 2>&1))"

echo "▶ 2/6 Python-Umgebung einrichten …"
[ -x "$DATEN/venv/bin/python" ] || "$PY" -m venv "$DATEN/venv"
"$DATEN/venv/bin/python" -m pip install -q --upgrade pip
"$DATEN/venv/bin/python" -m pip install -q bleak
echo "  ✓ bleak $("$DATEN/venv/bin/python" -c 'import importlib.metadata as m; print(m.version("bleak"))')"

echo "▶ 3/6 Empfänger-URL & Benutzerprofil"
if [ -f "$DATEN/einstellungen.json" ] && grep -q '"/exec' "$DATEN/einstellungen.json" 2>/dev/null || ( [ -f "$DATEN/einstellungen.json" ] && grep -q '/exec?' "$DATEN/einstellungen.json" ); then
  echo "  ✓ Empfänger-URL (/exec) schon gespeichert (zum Ändern: sh $ORDNER/dienst.sh url)"
else
  echo "  Füge die produktive Web-App-URL ein (aus Apps Script → Bereitstellen → Bereitstellungen verwalten"
  echo "  oder aus Health Auto Export – beginnt mit https://script.google.com/macros/s/ und enthält /exec?key=…):"
  read -r URL
  case "$URL" in
    https://script.google.com/macros/s/*/dev*)
      echo "✗ Das ist die Test-URL (/dev) – sie funktioniert nicht im Hintergrund."
      echo "  Bitte in Apps Script unter „Bereitstellen → Bereitstellungen verwalten“ die Web-App-URL mit /exec kopieren!"
      exit 1;;
    https://script.google.com/macros/s/*/exec*key=*) ;;
    *) echo "✗ Das sieht nicht nach der produktiven Empfänger-URL (/exec?key=…) aus. Skript bitte neu starten."; exit 1;;
  esac
  printf "  Welches Benutzerprofil nutzt du am Omron X7? [1 oder 2, Enter = 1]: "
  read -r BENUTZER
  BENUTZER="${BENUTZER:-1}"
  URL="$URL" BENUTZER="$BENUTZER" "$DATEN/venv/bin/python" -c '
import json, os
pfad = os.path.expanduser("~/.omron-bruecke/einstellungen.json")
e = json.load(open(pfad)) if os.path.exists(pfad) else {}
e["url"] = os.environ["URL"].strip()
e["benutzer"] = int(os.environ["BENUTZER"]) if os.environ["BENUTZER"] in ("1", "2") else 1
e.setdefault("mitteilungen", True)
json.dump(e, open(pfad, "w"), indent=2, ensure_ascii=False)
os.chmod(pfad, 0o600)
'
  echo "  ✓ Gespeichert in ~/.omron-bruecke/einstellungen.json (nur lokal auf diesem Mac)"
fi

echo
echo "▶ 4/6 Einmalige Bluetooth-Kopplung mit dem Omron X7"
echo "  WICHTIG: Vorher auf dem iPhone in Einstellungen → Bluetooth beim X7 auf"
echo "           „Dieses Gerät ignorieren“ tippen (und in OMRON connect entfernen),"
echo "           damit sich iPhone und Mac nicht um das X7 streiten."
echo
sh "$ORDNER/dienst.sh" stop >/dev/null 2>&1 || true
"$DATEN/venv/bin/python" "$ORDNER/bruecke.py" koppeln

echo
echo "▶ 5/6 Erster Test-Abruf & Hintergrunddienst starten"
echo "  Falls am X7 das Bluetooth-Symbol nicht mehr blinkt, kurz die Bluetooth-Taste drücken."
"$DATEN/venv/bin/python" "$ORDNER/bruecke.py" sync --timeout 35 || echo "  ℹ Test-Abruf übersprungen – der Hintergrunddienst übernimmt automatisch bei der nächsten Messung."
sh "$ORDNER/dienst.sh" installieren

echo
echo "▶ 6/6 iPhone-Kurzbefehl „Blutdruck nach Health“ bauen & signieren"
if [ -f "$REPO/kurzbefehle/blutdruck_kurzbefehl_bauen.py" ]; then
  "$DATEN/venv/bin/python" "$REPO/kurzbefehle/blutdruck_kurzbefehl_bauen.py"
fi

echo
echo "============================================================"
echo "  ✓ Einrichtung abgeschlossen!"
echo "============================================================"
echo "  • Hintergrunddienst prüfen:  sh $ORDNER/dienst.sh status"
echo "  • Live-Protokoll ansehen:    sh $ORDNER/dienst.sh log"
echo "  • Falls macOS nach der Anmeldung einmal fragt, ob Python Bluetooth"
echo "    verwenden darf: auf „Erlauben“ klicken."
echo "  • Nächster Schritt: Den signierten Kurzbefehl „Blutdruck nach Health.shortcut“"
echo "    per AirDrop aufs iPhone schicken (siehe OMRON-BRUECKE.md)."
