"""Sucht per Bluetooth nach Omron-Geräten und merkt sich die Kennung des X7 (macOS: UUID statt MAC-Adresse)."""
import asyncio
import json
import os
import sys
import time

from bleak import BleakScanner

from geraet import ist_omron_werbung

DATEN = os.path.expanduser("~/.omron-bruecke")
EINST = os.path.join(DATEN, "einstellungen.json")
ORDNER = os.path.dirname(os.path.abspath(__file__))


async def main(sek: int):
    gefunden = {}

    def cb(dev, adv):
        name = adv.local_name or dev.name or ""
        if not ist_omron_werbung(name, adv):
            return
        neu = dev.address not in gefunden
        gefunden[dev.address] = {
            "name": name,
            "kennung": dev.address,
            "rssi": adv.rssi,
            "dienste": [u.lower() for u in (adv.service_uuids or [])],
            "hersteller": {str(k): v.hex() for k, v in (adv.manufacturer_data or {}).items()},
            "zuletzt": time.strftime("%H:%M:%S"),
        }
        if neu:
            print(f"  ✓ gefunden: {name or '(ohne Namen)'} · Kennung {dev.address} · Signal {adv.rssi} dBm", flush=True)

    try:
        async with BleakScanner(cb):
            for i in range(sek):
                await asyncio.sleep(1)
                if i % 10 == 9:
                    print(f"  … {i + 1} s", flush=True)
                if len(gefunden) == 1 and i >= 4:
                    break
    except Exception as e:
        print(f"✗ Bluetooth nicht verfügbar: {e}")
        print("  Systemeinstellungen → Datenschutz & Sicherheit → Bluetooth → Terminal einschalten, dann neu starten.")
        sys.exit(2)

    os.makedirs(os.path.join(ORDNER, "protokoll"), exist_ok=True)
    with open(os.path.join(ORDNER, "protokoll", "suche.json"), "w", encoding="utf-8") as f:
        json.dump(gefunden, f, indent=2, ensure_ascii=False)

    if not gefunden:
        print("✗ Kein Omron-Gerät gesehen. Bluetooth-Taste am X7 drücken und erneut starten.")
        sys.exit(1)

    g = max(gefunden.values(), key=lambda x: x.get("rssi", -999))
    os.makedirs(DATEN, exist_ok=True)
    e = json.load(open(EINST, encoding="utf-8")) if os.path.exists(EINST) else {}
    e["geraet"] = g["kennung"]
    e["geraetName"] = g["name"]
    with open(EINST, "w", encoding="utf-8") as f:
        json.dump(e, f, indent=2, ensure_ascii=False)
    os.chmod(EINST, 0o600)
    print(f"  ✓ X7 gemerkt: {g['name'] or '(ohne Namen)'} ({g['kennung']})")


if __name__ == "__main__":
    asyncio.run(main(int(sys.argv[1]) if len(sys.argv) > 1 else 60))
