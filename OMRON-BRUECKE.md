# Omron-Mac-Brücke & automatischer Apple-Health-Rücksync

Damit landen Blutdruck und Puls vom **Omron X7 Smart AFib** (und älteren X7/M7-Modellen) nach jeder Messung **völlig ohne `OMRON connect` und ohne `Health Auto Export`** innerhalb weniger Sekunden im Gesundheitscockpit **und** automatisch in Apple Health:

```text
Omron X7 Smart AFib (Bluetooth LE direkt nach Messung)
  │
  ▼
Mac-Hintergrunddienst (launchd · omron-bruecke/bruecke.py)
  │  liest neue Messungen automatisch aus (mit Offline-Warteschlange & macOS-Hinweis)
  ▼
Google Apps Script (empfaenger/Code.gs) → Firestore → Gesundheitscockpit (sofort!)
  │
  │  GET ?bd=neu  →  iOS-Kurzbefehl „Blutdruck nach Health“  →  GET ?bd=ack
  ▼
Apple Health (Blutdruck Systole/Diastole + Puls mit exaktem Zeitstempel, duplikatfrei)
```

---

## Warum diese Lösung stabil ist

1. **Kein `OMRON connect` mehr nötig:** Das X7 spricht direkt mit dem Mac-Hintergrunddienst. iOS kann keine Bluetooth-App mehr im Hintergrund einschlafen lassen.
2. **Kein `Health Auto Export` für Blutdruck nötig:** Das Cockpit bekommt die Werte direkt vom Mac-Dienst.
3. **Apple Health wird trotzdem automatisch gefüllt:** Apple blockiert bei gesperrtem iPhone nur das *Lesen* aus Apple Health – **Schreiben** (*Health-Beispiel protokollieren*) funktioniert zuverlässig über Apples eigene Kurzbefehle-Automationen. Jeder übertragene Messwert wird danach über `?bd=ack` quittiert, sodass niemals Duplikate entstehen.

---

## Einrichtung (einmalig, ca. 5 Minuten)

### Schritt 1: Apps Script aktualisieren

1. **script.google.com** → Projekt **Gesundheitscockpit Empfänger** öffnen.
2. Den gesamten Inhalt von `empfaenger/Code.gs` übernehmen und speichern.
3. **Bereitstellen → Bereitstellungen verwalten → Bearbeiten (Stift) → Version „Neue Version“ → Bereitstellen.** *(Die Web-App-URL bleibt gleich.)*
4. Optional zum Prüfen im Editor oben die Funktion **`bdFuerHealthTesten`** ausführen.

### Schritt 2: Altes Bluetooth-Pairing am iPhone sauber entfernen

> **Wichtig:** Das Omron X7 unterstützt pro Nutzerprofil nur **einen** stabil gekoppelten Bluetooth-Partner gleichzeitig.

1. Am iPhone: **Einstellungen → Bluetooth** → beim Omron X7 auf **(i) → Dieses Gerät ignorieren** tippen.
2. In **OMRON connect** das Gerät ebenfalls entfernen (oder die App künftig nicht mehr mit dem X7 koppeln).
3. In **Health Auto Export** die Automation **„Cockpit Blutdruck“** deaktivieren (wie früher beim Gewicht nach dem Umstieg auf Garmin).

### Schritt 3: Mac-Brücke installieren (ein Befehl)

Im Terminal auf dem Mac ausführen:

```bash
sh ~/Gesundheitscockpit/omron-bruecke/installieren.sh
```

Das Skript erledigt alles der Reihe nach:
1. Legt eine eigene Python-Umgebung unter `~/.omron-bruecke/venv` an (nur `bleak`).
2. Fragt nach deiner Empfänger-URL (`https://script.google.com/macros/s/…/exec?key=…`) und deinem Benutzerprofil am X7 (`1` oder `2`) – beides wird **nur lokal** in `~/.omron-bruecke/einstellungen.json` (Rechte `600`, niemals in Git) gespeichert.
3. Koppelt das Omron X7 einmalig mit dem Mac *(am X7 die Bluetooth-Taste gedrückt halten bis `-P-` blinkt; fragt macOS „Verbinden“ / „Koppeln“, bestätigen)*.
4. Führt einen ersten Test-Abruf durch und installiert den automatischen macOS-Hintergrunddienst (`de.vjbackhaus.omron-bruecke`, startet automatisch bei jeder Mac-Anmeldung).
5. Erzeugt und signiert automatisch deinen persönlichen iPhone-Kurzbefehl **`kurzbefehle/Blutdruck nach Health.shortcut`** (mit deiner gespeicherten URL bereits fertig eingetragen) und zeigt ihn im Finder an.

> **Hinweis zu macOS Bluetooth-Rechten:** Wenn der Hintergrunddienst nach der Anmeldung das erste Mal startet und macOS fragt, ob **Python** Bluetooth verwenden darf, einmal auf **„Erlauben“** klicken (prüfbar unter *Systemeinstellungen → Datenschutz & Sicherheit → Bluetooth*).

### Schritt 4: Apple-Health-Rücksync aufs iPhone bringen

1. Im Finder die frisch erstellte Datei **`Blutdruck nach Health.shortcut`** per **Rechtsklick → Teilen → AirDrop** ans iPhone senden und **„Kurzbefehl hinzufügen“** tippen.
2. In der **Kurzbefehle-App** den Kurzbefehl einmal von Hand antippen und den Schreibzugriff auf **Apple Health** (*Blutdruck* + *Herzfrequenz*) mit **„Immer erlauben“** freigeben.
3. In **Kurzbefehle → Automation (+)** 2–3 unsichtbare Automationen mit **„Sofort ausführen“** *(Bestätigung AUS, Benachrichtigung AUS)* auf **„Blutdruck nach Health“** anlegen, z. B.:
   - **Tageszeit → 08:30** *(täglich)*
   - **Tageszeit → 19:30** *(täglich)*
   - **Ladegerät → Wird verbunden** *(holt Werte immer nebenbei nach, sobald das iPhone ans Kabel/MagSafe kommt)*

Fertig! Sobald du am X7 misst, fängt der Mac die Messung innerhalb von Sekunden per Bluetooth auf, zeigt eine kurze macOS-Mitteilung, sendet sie sofort ins Gesundheitscockpit – und beim nächsten unsichtbaren Lauf des iPhone-Kurzbefehls landen alle Einzelwerte samt Puls und exakter Uhrzeit automatisch in Apple Health.

---

## Steuerung & Fehlersuche am Mac

Alle Befehle laufen über das kleine Steuer-Skript `omron-bruecke/dienst.sh`:

```bash
sh ~/Gesundheitscockpit/omron-bruecke/dienst.sh status    # Status, letzter Sync & letzte Logzeilen
sh ~/Gesundheitscockpit/omron-bruecke/dienst.sh log       # Live-Protokoll verfolgen
sh ~/Gesundheitscockpit/omron-bruecke/dienst.sh sync      # Einmalig manuell auslesen
sh ~/Gesundheitscockpit/omron-bruecke/dienst.sh koppeln   # Bluetooth-Kopplung neu herstellen
sh ~/Gesundheitscockpit/omron-bruecke/dienst.sh url       # Empfänger-URL (/exec) ändern & Kurzbefehl neu bauen
sh ~/Gesundheitscockpit/omron-bruecke/dienst.sh neustart  # Hintergrunddienst neu bauen & starten
sh ~/Gesundheitscockpit/omron-bruecke/dienst.sh stop      # Hintergrunddienst anhalten
```

- **Mac war beim Messen aus / unterwegs gemessen?** Kein Problem: Das X7 speichert bis zu 100 Messungen intern. Bei der nächsten Messung in Mac-Reichweite (oder kurzem Druck auf die Bluetooth-Taste am X7) überträgt die Brücke alle verpassten Messungen der letzten 90 Tage (also den kompletten X7-Speicher) automatisch nach.
- **Kein WLAN beim Messen?** Die Brücke legt die Werte in `~/.omron-bruecke/warteschlange.json` ab und liefert sie jede Minute automatisch nach, sobald das Netz wieder da ist.
- **Kurzbefehl später neu erzeugen:** `python3 ~/Gesundheitscockpit/kurzbefehle/blutdruck_kurzbefehl_bauen.py`
