"""
Omron-Mac-Brücke für das Gesundheitscockpit.

Liest das Omron X7 Smart AFib direkt per Bluetooth LE aus (ohne OMRON connect
und ohne Health Auto Export) und sendet neue Messwerte unmittelbar an den
Gesundheitscockpit-Empfänger (Google Apps Script → Firestore).

Unterbefehle:
  koppeln   Einmalige Bluetooth-Kopplung mit dem X7 herstellen
  sync      Einmalig auf das X7 warten, auslesen und neue Messwerte senden
  daemon    Hintergrunddienst (wird von launchd automatisch gestartet)
  status    Konfiguration, letzter Abgleich und Warteschlange anzeigen
"""

import argparse
import asyncio
import datetime
import json
import logging
import logging.handlers
import os
import signal
import subprocess
import sys
import time
import urllib.error
import urllib.request
from typing import Dict, List, Optional, Tuple

from bleak import BleakScanner

from geraet import OMRON_HERSTELLER_ID, geraet_koppeln, ist_omron_werbung, messungen_auslesen

DATEN_DIR = os.path.expanduser("~/.omron-bruecke")
EINST_PFAD = os.path.join(DATEN_DIR, "einstellungen.json")
GESENDET_PFAD = os.path.join(DATEN_DIR, "gesendet.json")
QUEUE_PFAD = os.path.join(DATEN_DIR, "warteschlange.json")
LOG_PFAD = os.path.join(DATEN_DIR, "daemon.log")

STANDARD_MAX_ALTER_TAGE = 90
SCAN_DAUER_SEK = 6.0
SCAN_PAUSE_SEK = 10.0
SCAN_IO_TIMEOUT_SEK = 10.0
AUSLESE_TIMEOUT_SEK = 60.0
MAX_SCAN_FEHLER = 5
COOLDOWN_OK_SEK = 10
COOLDOWN_FEHLER_SEK = 15
QUEUE_INTERVALL_SEK = 60
QUELLE_NAME = "Omron X7 (Mac-Brücke)"

log = logging.getLogger("omron-bruecke")


def ordner_sichern():
    os.makedirs(DATEN_DIR, exist_ok=True)
    try:
        os.chmod(DATEN_DIR, 0o700)
    except OSError:
        pass


def logging_einrichten(datei_log: bool = False, debug: bool = False):
    ordner_sichern()
    level = logging.DEBUG if debug else logging.INFO
    fmt = logging.Formatter("%(asctime)s [%(levelname)s] %(message)s", "%Y-%m-%d %H:%M:%S")
    root = logging.getLogger()
    root.setLevel(level)
    root.handlers.clear()

    sh = logging.StreamHandler(sys.stdout)
    sh.setFormatter(fmt)
    root.addHandler(sh)

    if datei_log:
        fh = logging.handlers.RotatingFileHandler(LOG_PFAD, maxBytes=2 * 1024 * 1024, backupCount=2, encoding="utf-8")
        fh.setFormatter(fmt)
        root.addHandler(fh)


def json_laden(pfad: str, standard):
    if not os.path.exists(pfad):
        return standard
    try:
        with open(pfad, "r", encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return standard


def json_speichern(pfad: str, daten):
    ordner_sichern()
    tmp = pfad + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(daten, f, indent=2, ensure_ascii=False)
    os.chmod(tmp, 0o600)
    os.replace(tmp, pfad)


def einstellungen_laden() -> Dict:
    return json_laden(EINST_PFAD, {})


def einstellungen_speichern(e: Dict):
    json_speichern(EINST_PFAD, e)


def messung_schluessel(rec: Dict) -> str:
    dt = rec["datetime"]
    dt_str = dt.strftime("%Y-%m-%dT%H:%M:%S") if isinstance(dt, datetime.datetime) else str(dt)
    return f"{dt_str}|{rec['sys']}|{rec['dia']}|{rec.get('bpm') or 0}"


def zu_serialisierbar(rec: Dict) -> Dict:
    dt = rec["datetime"]
    if isinstance(dt, datetime.datetime):
        lokal = dt.astimezone()
        hae_datum = lokal.strftime("%Y-%m-%d %H:%M:%S %z")
        iso = lokal.isoformat()
    else:
        hae_datum = rec["hae_datum"]
        iso = rec["iso"]
    return {
        "key": rec.get("key") or messung_schluessel(rec),
        "iso": iso,
        "hae_datum": hae_datum,
        "sys": int(rec["sys"]),
        "dia": int(rec["dia"]),
        "bpm": int(rec["bpm"]) if rec.get("bpm") else None,
        "ihb": int(rec.get("ihb") or 0),
        "mov": int(rec.get("mov") or 0),
    }


def hae_payload_bauen(messungen: List[Dict]) -> Dict:
    bd_liste = []
    hf_liste = []
    for m in messungen:
        bd_liste.append({
            "date": m["hae_datum"],
            "systolic": m["sys"],
            "diastolic": m["dia"],
            "source": QUELLE_NAME,
        })
        if m.get("bpm"):
            hf_liste.append({
                "date": m["hae_datum"],
                "qty": m["bpm"],
                "source": QUELLE_NAME,
            })
    metrics = [{"name": "blood_pressure", "units": "mmHg", "data": bd_liste}]
    if hf_liste:
        metrics.append({"name": "heart_rate", "units": "count/min", "data": hf_liste})
    return {"data": {"metrics": metrics}}


def an_empfaenger_senden(url: str, messungen: List[Dict]) -> str:
    payload = json.dumps(hae_payload_bauen(messungen)).encode("utf-8")
    req = urllib.request.Request(
        url,
        data=payload,
        headers={"Content-Type": "application/json; charset=utf-8", "User-Agent": "OmronMacBruecke/2.0"},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=25) as resp:
        body = resp.read().decode("utf-8", errors="replace").strip()
        if resp.status >= 300 or not body.startswith("OK"):
            raise RuntimeError(f"Empfänger-Antwort ({resp.status}): {body[:200]}")
        return body


def macos_mitteilung(titel: str, text: str):
    try:
        esc_t = titel.replace("\\", "\\\\").replace('"', '\\"')
        esc_m = text.replace("\\", "\\\\").replace('"', '\\"')
        subprocess.run(
            ["osascript", "-e", f'display notification "{esc_m}" with title "{esc_t}"'],
            check=False,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=5,
        )
    except Exception:
        pass


def warteschlange_absenden(einst: Dict) -> int:
    """Versucht, zwischengespeicherte Messungen an Code.gs nachzuliefern."""
    url = einst.get("url")
    queue: List[Dict] = json_laden(QUEUE_PFAD, [])
    if not url or not queue:
        return 0
    try:
        antwort = an_empfaenger_senden(url, queue)
    except Exception as exc:
        log.warning("Nachsenden fehlgeschlagen (%d in Warteschlange): %s", len(queue), exc)
        return 0

    gesendet = json_laden(GESENDET_PFAD, {"keys": [], "letzterSync": None})
    bekannt = set(gesendet.get("keys", []))
    for m in queue:
        if m["key"] not in bekannt:
            gesendet["keys"].append(m["key"])
            bekannt.add(m["key"])
    gesendet["keys"] = gesendet["keys"][-1000:]
    gesendet["letzterSync"] = datetime.datetime.now().astimezone().isoformat(timespec="seconds")
    json_speichern(GESENDET_PFAD, gesendet)
    json_speichern(QUEUE_PFAD, [])
    log.info("✓ %d zwischengespeicherte Messung(en) nachgesendet (%s)", len(queue), antwort)
    return len(queue)


def neue_messungen_verarbeiten(einst: Dict, roh_messungen: List[Dict], max_alter_tage: int) -> Tuple[int, int]:
    """
    Filtert neue Messungen, sendet sie an Code.gs (oder legt sie bei Netzproblemen
    in die Offline-Warteschlange). Gibt (neu_gesamt, sofort_gesendet) zurück.
    """
    gesendet = json_laden(GESENDET_PFAD, {"keys": [], "letzterSync": None})
    bekannt = set(gesendet.get("keys", []))
    queue: List[Dict] = json_laden(QUEUE_PFAD, [])
    in_queue = {m["key"] for m in queue}

    grenze = None
    if max_alter_tage > 0:
        grenze = datetime.datetime.now() - datetime.timedelta(days=max_alter_tage)

    neu: List[Dict] = []
    for rec in roh_messungen:
        if grenze and rec["datetime"] < grenze:
            continue
        item = zu_serialisierbar(rec)
        if item["key"] in bekannt or item["key"] in in_queue:
            continue
        neu.append(item)

    if not neu:
        return 0, 0

    zu_senden = queue + neu
    url = einst.get("url")
    if not url:
        json_speichern(QUEUE_PFAD, zu_senden)
        log.error("Keine Empfänger-URL in %s gespeichert – Messungen in Warteschlange gelegt.", EINST_PFAD)
        return len(neu), 0

    try:
        antwort = an_empfaenger_senden(url, zu_senden)
        for m in zu_senden:
            if m["key"] not in bekannt:
                gesendet["keys"].append(m["key"])
                bekannt.add(m["key"])
        gesendet["keys"] = gesendet["keys"][-1000:]
        gesendet["letzterSync"] = datetime.datetime.now().astimezone().isoformat(timespec="seconds")
        json_speichern(GESENDET_PFAD, gesendet)
        json_speichern(QUEUE_PFAD, [])
        log.info("✓ %d neue Messung(en) ans Gesundheitscockpit gesendet (%s)", len(neu), antwort)

        if einst.get("mitteilungen", True):
            letzte = neu[-1]
            puls_txt = f" · Puls {letzte['bpm']}" if letzte.get("bpm") else ""
            mehr = f" ({len(neu)} Werte)" if len(neu) > 1 else ""
            macos_mitteilung(
                "Gesundheitscockpit · Blutdruck",
                f"{letzte['sys']}/{letzte['dia']} mmHg{puls_txt}{mehr} übertragen",
            )
        return len(neu), len(neu)
    except Exception as exc:
        json_speichern(QUEUE_PFAD, zu_senden)
        log.warning("Senden fehlgeschlagen – %d Messung(en) für automatischen Neuversuch gemerkt: %s", len(zu_senden), exc)
        return len(neu), 0


def passt_zu_geraet(dev, adv, ziel_uuid: Optional[str], ziel_name: Optional[str] = None) -> bool:
    if ziel_uuid and dev.address.upper() == ziel_uuid.upper():
        return True
    name = adv.local_name or dev.name or ""
    if ziel_name and name and name.upper() == ziel_name.upper():
        return True
    if not ziel_uuid and not ziel_name and ist_omron_werbung(name, adv):
        return True
    return False


def omron_werbe_signatur(adv) -> Optional[str]:
    """
    Liest die Omron-Herstellerdaten (Company ID 0x020E) aus der BLE-Werbung als Hex-String.
    Beim HEM-7380T1 (WLD3.0) enthält dieses Paket Sequenznummer und Datensatzzähler:
    im Leerlauf bleibt es bitgenau gleich und ändert sich sofort nach jeder neuen Messung.
    """
    mfr = getattr(adv, "manufacturer_data", None) or {}
    daten = mfr.get(OMRON_HERSTELLER_ID)
    if not daten:
        return None
    return bytes(daten).hex()


def letzte_adv_sig_laden() -> Optional[str]:
    gesendet = json_laden(GESENDET_PFAD, {"keys": [], "letzterSync": None})
    sig = gesendet.get("letzteAdvSig")
    return str(sig) if sig else None


def letzte_adv_sig_speichern(sig: str):
    gesendet = json_laden(GESENDET_PFAD, {"keys": [], "letzterSync": None})
    if gesendet.get("letzteAdvSig") == sig:
        return
    gesendet["letzteAdvSig"] = sig
    json_speichern(GESENDET_PFAD, gesendet)


async def auf_geraet_warten(ziel_uuid: Optional[str], timeout_sek: float):
    """Wartet per BLE-Scan auf das Omron X7 und gibt (BLEDevice, name) zurück."""
    gefunden = asyncio.Event()
    treffer = {"dev": None, "name": ""}

    def cb(dev, adv):
        if gefunden.is_set():
            return
        name = adv.local_name or dev.name or ""
        if passt_zu_geraet(dev, adv, ziel_uuid):
            treffer["dev"] = dev
            treffer["name"] = name
            gefunden.set()

    async with BleakScanner(cb):
        try:
            await asyncio.wait_for(gefunden.wait(), timeout=timeout_sek)
        except asyncio.TimeoutError:
            return None, ""
    return treffer["dev"], treffer["name"]


async def befehl_koppeln(args):
    einst = einstellungen_laden()
    ziel_uuid = einst.get("geraet")
    print("▶ Warte auf Bluetooth-Signal vom Omron X7 (bis 60 s) …")
    print("  Am X7 jetzt die Bluetooth-Taste gedrückt halten bis 'P' blinkt (oder kurz drücken).")
    dev, name = await auf_geraet_warten(ziel_uuid, timeout_sek=60.0)
    if dev is None and ziel_uuid:
        # Fallback: falls macOS eine neue UUID vergeben hat
        print("  Gespeicherte Kennung nicht gesehen – suche allgemein nach Omron-Geräten …")
        dev, name = await auf_geraet_warten(None, timeout_sek=30.0)
    if dev is None:
        print("✗ Kein Omron X7 gefunden. Bitte Bluetooth am X7 aktivieren und erneut starten.")
        return 1

    print(f"  ✓ X7 erkannt: {name or '(ohne Namen)'} ({dev.address})")
    print("  ▶ Stelle Verbindung her & lese Testdaten – falls macOS fragt, auf „Verbinden“ klicken …")
    await asyncio.sleep(0.4)
    benutzer = int(einst.get("benutzer", 1))
    try:
        modell, messungen = await geraet_koppeln(
            dev,
            benutzer=benutzer,
            modell_hinweis=einst.get("modell"),
            timeout=45.0,
        )
    except Exception as exc:
        if "Code=14" in str(exc) or "Peer removed pairing" in str(exc):
            print("✗ Bluetooth-Kopplung veraltet (macOS Code 14):")
            print("  1. Auf dem Mac: Systemeinstellungen → Bluetooth → beim „X7 Smart AFib“ auf (i) → „Dieses Gerät ignorieren“.")
            print("  2. Am X7 die Bluetooth-Taste gedrückt halten, bis „P“ blinkt.")
            print("  3. Danach diesen Schritt erneut starten.")
            return 1
        raise
    einst["geraet"] = dev.address
    if name:
        einst["geraetName"] = name
    einst["modell"] = modell
    einst.setdefault("benutzer", benutzer)
    einst.setdefault("mitteilungen", True)
    einstellungen_speichern(einst)
    print(f"  ✓ Kopplung & Auslesen erfolgreich! Modell: {modell.upper()}, Benutzer {benutzer}, {len(messungen)} Messwert(e) im Speicher.")
    for rec in messungen[-3:]:
        p_txt = f" · Puls {rec['bpm']}" if rec.get("bpm") else ""
        print(f"    • {rec['datetime'].strftime('%d.%m.%Y %H:%M:%S')}: {rec['sys']}/{rec['dia']} mmHg{p_txt}")
    if messungen and "/exec" in str(einst.get("url", "")):
        neu, gesendet = neue_messungen_verarbeiten(einst, messungen, max_alter_tage=STANDARD_MAX_ALTER_TAGE)
        if gesendet:
            print(f"  ✓ {gesendet} neue Messung(en) direkt ins Gesundheitscockpit übertragen.")
    return 0


async def befehl_sync(args):
    einst = einstellungen_laden()
    warteschlange_absenden(einst)
    ziel_uuid = einst.get("geraet")
    print(f"▶ Warte auf Omron X7 (bis {args.timeout} s) – BT-Taste kurz drücken oder messen …")
    dev, name = await auf_geraet_warten(ziel_uuid, timeout_sek=float(args.timeout))
    if dev is None:
        print("✗ Omron X7 nicht gesehen.")
        return 1

    await asyncio.sleep(0.4)
    benutzer = int(einst.get("benutzer", 1))
    try:
        modell, messungen = await messungen_auslesen(dev, benutzer=benutzer, modell_hinweis=einst.get("modell"))
    except Exception as exc:
        if "Code=14" in str(exc) or "Peer removed pairing" in str(exc):
            print("✗ Bluetooth-Kopplung veraltet (macOS Code 14):")
            print("  Auf dem Mac unter Systemeinstellungen → Bluetooth das „X7 Smart AFib“ ignorieren,")
            print("  am X7 „P“ blinken lassen und einmal  sh ~/Gesundheitscockpit/omron-bruecke/dienst.sh koppeln  ausführen.")
            return 1
        raise
    if einst.get("modell") != modell or einst.get("geraet") != dev.address:
        einst["modell"] = modell
        einst["geraet"] = dev.address
        if name:
            einst["geraetName"] = name
        einstellungen_speichern(einst)

    print(f"  ✓ {len(messungen)} Messung(en) auf dem X7 (Benutzer {benutzer}) gelesen.")
    neu, gesendet = neue_messungen_verarbeiten(einst, messungen, max_alter_tage=args.tage)
    if neu == 0:
        print("  ℹ Keine neuen Messungen seit dem letzten Abgleich.")
    elif gesendet == neu:
        print(f"  ✓ {gesendet} neue Messung(en) erfolgreich ins Gesundheitscockpit übertragen.")
    else:
        print(f"  ⚠ {neu} neue Messung(en) in der Offline-Warteschlange gespeichert.")
    return 0


async def kurz_scannen(
    ziel_uuid: Optional[str],
    ziel_name: Optional[str],
    dauer_sek: float,
    letzte_adv_sig: Optional[str],
    hat_herstellerdaten: bool,
    stop_event: asyncio.Event,
    nur_sig: bool = False,
) -> Tuple[Dict, bool]:
    """
    Führt einen frischen, zeitlich begrenzten BLE-Scan aus.

    Wichtig unter macOS (CoreBluetooth):
    1. bleak nutzt scanForPeripheralsWithServices(options=None) → AllowDuplicates=NO.
       In einem offenen Dauer-Scan meldet macOS geänderte 0x020E-Werbedaten nach dem
       ersten Treffer nicht erneut. Ein frischer Scan je Zyklus umgeht das vollständig.
    2. Nach Ruhezustand/DarkWake friert ein dauerhaft offener CoreBluetooth-Scan oft
       still ein. Frische Kurz-Scans + Start/Stop-Timeouts stellen den Betrieb sofort
       wieder her.
    """
    gefunden_event = asyncio.Event()
    treffer: Dict = {"dev": None, "name": "", "sig": None}

    def cb(dev, adv):
        nonlocal hat_herstellerdaten
        if gefunden_event.is_set():
            return
        name = adv.local_name or dev.name or ""
        if not passt_zu_geraet(dev, adv, ziel_uuid, ziel_name):
            return
        sig = omron_werbe_signatur(adv)
        if nur_sig:
            if sig:
                treffer["dev"] = dev
                treffer["name"] = name
                treffer["sig"] = sig
                gefunden_event.set()
            return
        if sig:
            hat_herstellerdaten = True
            if sig == letzte_adv_sig:
                return
            treffer["dev"] = dev
            treffer["name"] = name
            treffer["sig"] = sig
            gefunden_event.set()
            return
        # Gerät sendet 0x020E-Statuspakete (z. B. X7 HEM-7380T1): statische iBeacon- (0x004C)
        # und leere Scan-Response-Pakete ignorieren, um Dauer-Verbindungen zu verhindern.
        if hat_herstellerdaten:
            return
        treffer["dev"] = dev
        treffer["name"] = name
        treffer["sig"] = None
        gefunden_event.set()

    scanner = BleakScanner(cb)
    gestartet = False
    try:
        await asyncio.wait_for(scanner.start(), timeout=SCAN_IO_TIMEOUT_SEK)
        gestartet = True
        t_gefunden = asyncio.create_task(gefunden_event.wait())
        t_stop = asyncio.create_task(stop_event.wait())
        try:
            _, pending = await asyncio.wait(
                (t_gefunden, t_stop),
                timeout=dauer_sek,
                return_when=asyncio.FIRST_COMPLETED,
            )
            for p in pending:
                p.cancel()
            if pending:
                await asyncio.gather(*pending, return_exceptions=True)
        finally:
            for t in (t_gefunden, t_stop):
                if not t.done():
                    t.cancel()
    finally:
        if gestartet:
            try:
                await asyncio.wait_for(scanner.stop(), timeout=SCAN_IO_TIMEOUT_SEK)
            except Exception as exc:
                log.debug("Scanner-Stopp Hinweis: %s", exc)

    return treffer, hat_herstellerdaten


async def pause_mit_stopp(sekunden: float, stop_event: asyncio.Event):
    if sekunden <= 0 or stop_event.is_set():
        return
    try:
        await asyncio.wait_for(stop_event.wait(), timeout=sekunden)
    except asyncio.TimeoutError:
        pass


async def befehl_daemon(args):
    stop_event = asyncio.Event()
    loop = asyncio.get_running_loop()
    for sig in (signal.SIGINT, signal.SIGTERM):
        try:
            loop.add_signal_handler(sig, stop_event.set)
        except NotImplementedError:
            pass

    einst = einstellungen_laden()
    log.info(
        "Omron-Mac-Brücke gestartet (Gerät: %s, Benutzer: %s, Modell: %s, Zyklus: %.0fs Scan / %.0fs Pause)",
        einst.get("geraetName") or einst.get("geraet") or "beliebiges Omron",
        einst.get("benutzer", 1),
        einst.get("modell") or "Auto",
        SCAN_DAUER_SEK,
        SCAN_PAUSE_SEK,
    )

    letzter_abruf = 0.0
    letzter_cooldown = 0.0
    letzter_queue_check = 0.0
    letzte_wandzeit = time.time()
    letzte_mono = time.monotonic()
    scan_fehler = 0
    letzte_adv_sig = letzte_adv_sig_laden()
    hat_herstellerdaten = bool(letzte_adv_sig) or (str(einst.get("modell") or "").lower() == "hem-7380t")
    if letzte_adv_sig:
        log.info("Batterieschutz aktiv – verbinde erst bei neuem X7-Status (aktuell %s).", letzte_adv_sig)

    while not stop_event.is_set():
        einst = einstellungen_laden()
        jetzt_mono = time.monotonic()
        jetzt_wand = time.time()
        sleep_drift = (jetzt_wand - letzte_wandzeit) - (jetzt_mono - letzte_mono)
        letzte_wandzeit = jetzt_wand
        letzte_mono = jetzt_mono
        if sleep_drift > 20.0:
            log.info("Mac aus Ruhezustand erwacht (Pause %.0f s) – starte frischen Bluetooth-Scan.", sleep_drift)
            letzter_cooldown = 0.0
            warteschlange_absenden(einst)
            letzter_queue_check = jetzt_mono
        elif jetzt_mono - letzter_queue_check >= QUEUE_INTERVALL_SEK:
            warteschlange_absenden(einst)
            letzter_queue_check = jetzt_mono

        rest_cooldown = letzter_cooldown - (time.monotonic() - letzter_abruf)
        if rest_cooldown > 0:
            await pause_mit_stopp(rest_cooldown, stop_event)
            if stop_event.is_set():
                break

        ziel_uuid = einst.get("geraet")
        ziel_name = einst.get("geraetName")
        try:
            treffer, hat_herstellerdaten = await kurz_scannen(
                ziel_uuid=ziel_uuid,
                ziel_name=ziel_name,
                dauer_sek=SCAN_DAUER_SEK,
                letzte_adv_sig=letzte_adv_sig,
                hat_herstellerdaten=hat_herstellerdaten,
                stop_event=stop_event,
                nur_sig=False,
            )
            scan_fehler = 0
        except Exception as exc:
            scan_fehler += 1
            log.warning(
                "Bluetooth-Scan unterbrochen (%d/%d, z. B. Ruhezustand) – Neustart in 5 s: %s",
                scan_fehler,
                MAX_SCAN_FEHLER,
                exc,
            )
            if scan_fehler >= MAX_SCAN_FEHLER:
                log.error(
                    "Bluetooth-Scan %d× in Folge fehlgeschlagen – beende Prozess für sauberen launchd-Neustart.",
                    scan_fehler,
                )
                return 1
            await pause_mit_stopp(5.0, stop_event)
            continue

        if stop_event.is_set():
            break

        if treffer["dev"] is None:
            await pause_mit_stopp(SCAN_PAUSE_SEK, stop_event)
            continue

        dev = treffer["dev"]
        name = treffer["name"]
        adv_sig = treffer["sig"]
        log.info(
            "Omron X7 meldet Änderung (%s%s) – lese Messwerte aus …",
            name or dev.address,
            f", Adv {adv_sig}" if adv_sig else "",
        )
        # Kurze Pause, damit CoreBluetooth den Scanner sauber beendet hat
        await asyncio.sleep(0.4)
        try:
            benutzer = int(einst.get("benutzer", 1))
            modell, messungen = await asyncio.wait_for(
                messungen_auslesen(
                    dev,
                    benutzer=benutzer,
                    modell_hinweis=einst.get("modell"),
                    timeout=20.0,
                ),
                timeout=AUSLESE_TIMEOUT_SEK,
            )
            if einst.get("modell") != modell or einst.get("geraet") != dev.address:
                einst["modell"] = modell
                einst["geraet"] = dev.address
                if name:
                    einst["geraetName"] = name
                einstellungen_speichern(einst)

            neu, _ = neue_messungen_verarbeiten(einst, messungen, max_alter_tage=args.tage)
            if adv_sig:
                # Nach commit_settings_mirror setzt das X7 das Unread-Bit (z. B. 0x41 → 0x01) zurück.
                # Kurz passiv schnüffeln, um direkt die neue Ruhe-Signatur zu lernen (kein 2. Connect).
                gesetzte_sig = adv_sig
                await pause_mit_stopp(1.5, stop_event)
                if not stop_event.is_set():
                    try:
                        nach_treffer, _ = await kurz_scannen(
                            ziel_uuid=dev.address,
                            ziel_name=name or ziel_name,
                            dauer_sek=4.0,
                            letzte_adv_sig=None,
                            hat_herstellerdaten=True,
                            stop_event=stop_event,
                            nur_sig=True,
                        )
                        if nach_treffer.get("sig"):
                            gesetzte_sig = nach_treffer["sig"]
                    except Exception as exc:
                        log.debug("Nach-Sync-Signatur-Check Hinweis: %s", exc)
                letzte_adv_sig = gesetzte_sig
                letzte_adv_sig_speichern(gesetzte_sig)
                log.info("  ✓ Ruhe-Signatur gespeichert (%s) – warte auf nächste Messung.", gesetzte_sig)
            if neu == 0:
                log.info(
                    "X7 ausgelesen (%d gespeichert), keine neuen Messwerte – Ruhezustand aktiv bis nächste Messung.",
                    len(messungen),
                )
            letzter_abruf = time.monotonic()
            letzter_cooldown = COOLDOWN_OK_SEK
        except Exception as exc:
            log.warning("Auslesen fehlgeschlagen (nächster Versuch in %d s): %s", COOLDOWN_FEHLER_SEK, exc)
            letzter_abruf = time.monotonic()
            letzter_cooldown = COOLDOWN_FEHLER_SEK

    log.info("Omron-Mac-Brücke beendet.")
    return 0


def befehl_status():
    einst = einstellungen_laden()
    gesendet = json_laden(GESENDET_PFAD, {"keys": [], "letzterSync": None})
    queue = json_laden(QUEUE_PFAD, [])
    url = einst.get("url", "")
    url_maskiert = (url.split("?key=")[0] + "?key=***") if "?key=" in url else ("(gesetzt)" if url else "(fehlt)")

    print("Omron-Mac-Brücke – Status")
    print(f"  Gerät:          {einst.get('geraetName') or '(nicht eingerichtet)'} ({einst.get('geraet') or '–'})")
    print(f"  Modell:         {(einst.get('modell') or 'Auto').upper()}")
    print(f"  Benutzer:       {einst.get('benutzer', 1)}")
    print(f"  Empfänger-URL:  {url_maskiert}")
    print(f"  Letzter Sync:   {gesendet.get('letzterSync') or 'noch keiner'}")
    print(f"  Übertragen:     {len(gesendet.get('keys', []))} Messwert(e)")
    print(f"  Batterieschutz: {gesendet.get('letzteAdvSig') or 'lernt beim nächsten Kontakt'}")
    print(f"  Warteschlange:  {len(queue)} ausstehend")
    print(f"  Protokoll:      {LOG_PFAD}")
    return 0


def main():
    parser = argparse.ArgumentParser(description="Omron-Mac-Brücke für das Gesundheitscockpit")
    parser.add_argument("--debug", action="store_true", help="Ausführliches Debug-Log")
    sub = parser.add_subparsers(dest="cmd", required=True)

    sub.add_parser("koppeln", help="Einmalige Bluetooth-Kopplung mit dem X7")

    p_sync = sub.add_parser("sync", help="Einmalig auslesen und neue Messwerte senden")
    p_sync.add_argument("--timeout", type=int, default=45, help="Wartezeit in Sekunden (Standard: 45)")
    p_sync.add_argument("--tage", type=int, default=STANDARD_MAX_ALTER_TAGE, help="Max. Alter der Messungen in Tagen (0 = alle)")

    p_daemon = sub.add_parser("daemon", help="Dauerhafter Hintergrunddienst (launchd)")
    p_daemon.add_argument("--tage", type=int, default=STANDARD_MAX_ALTER_TAGE, help="Max. Alter der Messungen in Tagen (0 = alle)")

    sub.add_parser("status", help="Aktuellen Status anzeigen")

    args = parser.parse_args()
    if args.cmd == "status":
        sys.exit(befehl_status())

    logging_einrichten(datei_log=(args.cmd == "daemon"), debug=args.debug)
    if args.cmd == "koppeln":
        rc = asyncio.run(befehl_koppeln(args))
    elif args.cmd == "sync":
        rc = asyncio.run(befehl_sync(args))
    elif args.cmd == "daemon":
        rc = asyncio.run(befehl_daemon(args))
    else:
        rc = 1
    sys.exit(rc)


if __name__ == "__main__":
    main()
