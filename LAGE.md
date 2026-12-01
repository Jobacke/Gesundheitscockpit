# „Siri, Lage“ – Morgenbriefing

Ein Sprachbefehl, und Siri sagt dir in rund 30 Sekunden alles für den Tag:

1. **Dienst**: heute, nach dem Nachtdienst oder der nächste Dienst (RNM/RNH, RT1M, Fortbildung …)
2. **Training**: die heutige Einheit aus dem Trainingsplan (oder Ruhetag bzw. schon erledigt)
3. **Erholung**: Schlaf, Ruhepuls, HRV und Form (TSB). Die Regeln sind dieselben wie bei der Erholungs-Ampel im Cockpit.
4. **Wetter** in Neubiberg
5. **Fahrtag-Ampel** für die Versys
6. **Service & HU/AU**: Kilometer bis zum nächsten Service sowie Termin der nächsten HU & AU aus dem Moppedtagebuch. Bei weniger als 1.000 km (oder Service-Termin in höchstens 30 Tagen) bzw. ab 2 Monaten vor HU/AU-Fälligkeit kommt ein Hinweis, bei Überfälligkeit ein „Achtung“.

Beispiel:
> Hallo, Johannes. Samstag, 28. November. Der Nachtdienst bis 7:06 Uhr liegt hinter dir. Danach frei. Nächster Dienst übermorgen: RT1M, Frühschicht, ab 6:54 Uhr. Training: VO2max 3x3, 54 Minuten bei 245 Watt. Du bist eingeschränkt erholt: 7 Stunden 18 Schlaf, nach Nachtdienst. Die Intensität besser reduzieren. Wetter in Neubiberg: bedeckt, 6 Grad, Regenrisiko 35 Prozent. Fahrtag-Ampel: Gelb. Fahren geht zwischen 14 Uhr und 16:15 Uhr, aber: kalt mit 6 Grad, die Reifen werden kaum warm und Schauerrisiko 35 Prozent.

## Wie es funktioniert

**Kurzbefehl „Lage“ → Empfänger (Apps Script, `?lage=text`) → Kalender + Firestore + Open-Meteo → Sprechtext**

Ein neuer Server ist nicht nötig. Die Lage läuft im vorhandenen Apps-Script-Projekt **„Gesundheitscockpit Empfänger“** mit, das Kalender, Firestore und den geheimen Schlüssel schon hat.

| Baustein | Quelle |
|---|---|
| Dienst | Kalender „Veronika und Johannes“: Termine mit Uhrzeit (gleiche Erkennung wie `dienstAktualisieren`) |
| Trainingsplan | derselbe Kalender: Ganztagestermine „🚴 Zwift: …“ / „🧘 Ruhetag …“ aus `sync_calendar.py` |
| Erholung | Firestore `health/{Datum}` (Schlaf, Ruhepuls, HRV, Schnitt der letzten 28 Tage) und `training/{Datum}` (TSB aus Analytics) |
| Wetter | Open-Meteo, kostenlos und ohne Schlüssel, 30 Minuten zwischengespeichert |
| Service & HU/AU | Moppedtagebuch-Firestore (Projekt `moppedtagebuch`): `data/technical_data` (`currentKm`, `nextServiceDue`, `nextHuAu`) und die km-Werte aus `service` und `finance`, gleiche Rechnung wie die App |

## Einrichtung (ca. 5 Minuten)

1. **script.google.com** → Projekt *Gesundheitscockpit Empfänger* öffnen.
2. Links bei *Dateien* auf **+ → Skript** klicken, die neue Datei **`Lage`** nennen und den Inhalt von `empfaenger/Lage.gs` einfügen.
3. In **`Code.gs`** die Funktion `doGet` um eine Zeile ergänzen (oder die ganze `Code.gs` aus dem Repo übernehmen):
   ```js
   function doGet(e) {
     if (!keyOk_(e)) return text_('Kein Zugriff');
     if (e.parameter.lage) return lageAntwort_(e);   // ← neu
     return text_('Gesundheitscockpit-Empfänger läuft.');
   }
   ```
4. Oben die Funktion **`lageTesten`** wählen und **Ausführen**. Im Ausführungsprotokoll stehen dann der Sprechtext und das JSON.
   Neue Berechtigungen sind nicht nötig, denn Kalender, Firestore und externe Abrufe sind schon freigegeben.
   Beim ersten Lauf sucht das Skript im Moppedtagebuch deine Nutzer-UID und merkt sie sich als Skripteigenschaft `MOPPED_UID`.
   Das klappt, weil das Skript mit deinem Google-Konto läuft, dem auch das Firebase-Projekt `moppedtagebuch` gehört.
   Steht im JSON unter `service` ein Fehler wie `403 PERMISSION_DENIED`, gehört das Projekt einem anderen Konto. Dann musst du dieses Konto in der Google-Cloud-Konsole von `moppedtagebuch` unter *IAM* als *Cloud Datastore Viewer* eintragen.
5. **Bereitstellen → Bereitstellungen verwalten → Bearbeiten (Stift) → Version „Neue Version“ → Bereitstellen.** Die Adresse bleibt gleich.
6. Im Browser testen (Adresse wie bei Health Auto Export, nur mit `&lage=text` am Ende):
   `https://script.google.com/macros/s/…/exec?key=DEIN_SCHLÜSSEL&lage=text`

## Kurzbefehl „Lage“ auf dem iPhone

In der App **Kurzbefehle** einen neuen Kurzbefehl mit dem Namen **„Lage“** anlegen:

1. **URL**: `https://script.google.com/macros/s/…/exec?key=DEIN_SCHLÜSSEL&lage=text`
2. **Inhalte von URL abrufen** (Methode GET)
3. **Text sprechen**: Eingabe = *Inhalte von URL*, Sprache **Deutsch**, Geschwindigkeit etwas über der Mitte.

Danach reicht **„Siri, Lage“**. Das funktioniert auch auf der Apple Watch und am Mac.

Tipp: Unter *Automation → Wecker → Wird gestoppt* lässt sich die Lage auch automatisch nach dem Aufstehen vorlesen.

> Den Schlüssel nur im Kurzbefehl speichern, nie im Repo. Wer die URL samt Schlüssel kennt, kann die Lage abrufen (Dienst, Schlaf, Ruhepuls).

## Die Fahrtag-Ampel

Zuerst wird das **längste freie Zeitfenster bei Tageslicht** gesucht: ab 30 Minuten nach Sonnenaufgang bis Sonnenuntergang. Davon geht ab:
- die Zeit nach einem Nachtdienst bis 14 Uhr (erst schlafen)
- bei einem Tagdienst die Dienstzeit plus 1 Stunde davor und 30 Minuten danach
- vor einem Nachtdienst die letzten 4 Stunden vor Dienstbeginn
- bei einem Abruf im Laufe des Tages die schon vergangene Zeit

Ist das Fenster kürzer als 2 Stunden, ist die Ampel **rot**. Sonst wird das Wetter **innerhalb dieses Fensters** bewertet:

| | Rot | Gelb |
|---|---|---|
| Temperatur | unter 3 °C (Glätte) | unter 8 °C (kalte Reifen) |
| Schnee | im Fenster oder in den 48 h davor (Salz, Glätte) | – |
| Regen | ab 60 % oder ab 0,5 mm | ab 30 % |
| Nasse Straßen | – | ≥ 1 mm in den 12 h davor |
| Böen | ab 60 km/h | ab 45 km/h |
| Nebel / Gewitter | Gewitter | Nebel |
| Schlaf | unter 5 Stunden | Erholung „schlecht“ |
| Dienst | – | nach Nachtdienst, heute Nachtdienst |
| Versys | – | Service oder HU/AU überfällig |

Das Training blockiert keinen Fahrtag, weil Zwift auch abends geht. Bei einer harten Einheit kommt nur ein Hinweis.
Alle Grenzwerte stehen oben in `Lage.gs` unter `LAGE.FAHRT`. Mit einem **Saisonkennzeichen** trägst du die Monate in `saisonMonate` ein, z. B. `[3,4,5,6,7,8,9,10]`.

## JSON für das Board

`…&lage=json` liefert alles strukturiert: `dienst`, `plan`, `erholung`, `wetter`, `fahrtag`, `service`, `huAu` und `sprechtext`.

Die Lage-Kachel im Board (ab Version 2.4.0, `js/lage.js` im Repo App-Dashboard) holt genau diese Daten. Eingerichtet wird sie einmal pro Gerät:
Kachel **„Lage einrichten“** (oder ⚙) → dieselbe Adresse wie im Kurzbefehl einfügen → **„Testen & Speichern“**. Die Adresse bleibt nur im Browser dieses Geräts gespeichert.

## Aussprache

Siri liest eine Zahl direkt vor einem Punkt als Ordnungszahl („50.“ → „50ter“). Deshalb endet in `Lage.gs` kein Satz auf einer Zahl („10 Stunden und 50 Minuten.“, „plus 5 Punkten.“).
Kürzel mit Ziffer werden buchstabiert („RT1M“ → „R T eins M“, „GA1“ → „G A eins“). Jeder Abschnitt steht in einer eigenen Zeile, damit Siri dazwischen eine Pause macht.
