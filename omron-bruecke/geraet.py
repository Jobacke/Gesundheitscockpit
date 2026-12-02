"""
Bluetooth-LE-Treiber für das Omron X7 Smart AFib (HEM-7380T) und ältere X7/M7 (HEM-7361T).

Arbeitet direkt mit bleak auf macOS (CoreBluetooth) ohne globalen Zustand.
Erkennt anhand der GATT-Dienste automatisch das genaue Hardware-Protokoll.
"""

import asyncio
import datetime
import logging
from dataclasses import dataclass
from typing import Dict, List, Optional, Tuple

from bleak import BleakClient

log = logging.getLogger("omron-bruecke.geraet")

OMRON_FE4A_SERVICE = "0000fe4a-0000-1000-8000-00805f9b34fb"
OMRON_LEGACY_SERVICE = "ecbe3980-c9a2-11e1-b1bd-0002a5d5c51b"
OMRON_HERSTELLER_ID = 0x020E

LEGACY_RX_UUIDS = [
    "49123040-aee8-11e1-a74d-0002a5d5c51b",
    "4d0bf320-aee8-11e1-a0d9-0002a5d5c51b",
    "5128ce60-aee8-11e1-b84b-0002a5d5c51b",
    "560f1420-aee8-11e1-8184-0002a5d5c51b",
]
LEGACY_TX_UUIDS = [
    "db5b55e0-aee7-11e1-965e-0002a5d5c51b",
    "e0b8a060-aee7-11e1-92f4-0002a5d5c51b",
    "0ae12b00-aee8-11e1-a192-0002a5d5c51b",
    "10e1ba60-aee8-11e1-89e5-0002a5d5c51b",
]
LEGACY_UNLOCK_UUID = "b305b680-aee7-11e1-a730-0002a5d5c51b"
STANDARD_PAIRING_KEY = bytearray.fromhex("deadbeaf12341234deadbeaf12341234")


@dataclass(frozen=True)
class GeraeteProfil:
    modell: str
    service_uuid: str
    rx_uuids: Tuple[str, ...]
    tx_uuids: Tuple[str, ...]
    unlock_uuid: Optional[str]
    requires_unlock: bool
    os_bonding_only: bool
    user_start_addresses: Tuple[int, ...]
    records_per_user: Tuple[int, ...]
    record_size: int = 0x10
    block_size: int = 0x10


PROFIL_HEM_7380T = GeraeteProfil(
    modell="hem-7380t",
    service_uuid=OMRON_FE4A_SERVICE,
    rx_uuids=("49123040-aee8-11e1-a74d-0002a5d5c51b",),
    tx_uuids=("db5b55e0-aee7-11e1-965e-0002a5d5c51b",),
    unlock_uuid=None,
    requires_unlock=False,
    os_bonding_only=True,
    user_start_addresses=(0x01C4, 0x0804),
    records_per_user=(100, 100),
)

PROFIL_HEM_7361T = GeraeteProfil(
    modell="hem-7361t",
    service_uuid=OMRON_LEGACY_SERVICE,
    rx_uuids=tuple(LEGACY_RX_UUIDS),
    tx_uuids=tuple(LEGACY_TX_UUIDS),
    unlock_uuid=LEGACY_UNLOCK_UUID,
    requires_unlock=True,
    os_bonding_only=False,
    user_start_addresses=(0x0098, 0x06D8),
    records_per_user=(100, 100),
)

PROFILE_NACH_NAME = {
    "hem-7380t": PROFIL_HEM_7380T,
    "hem-7361t": PROFIL_HEM_7361T,
}


def ist_omron_werbung(name: str, adv) -> bool:
    uuids = [u.lower() for u in (adv.service_uuids or [])]
    hersteller = adv.manufacturer_data or {}
    upper = (name or "").upper()
    return (
        OMRON_FE4A_SERVICE in uuids
        or OMRON_LEGACY_SERVICE in uuids
        or OMRON_HERSTELLER_ID in hersteller
        or upper.startswith("BLESMART")
        or "OMRON" in upper
    )


def _bits_le(data: bytes, first_bit: int, last_bit: int) -> int:
    big = int.from_bytes(data, "little")
    width = last_bit - first_bit + 1
    shifted = big >> (len(data) * 8 - (last_bit + 1))
    return shifted & ((1 << width) - 1)


def parse_record(raw: bytes) -> Optional[Dict]:
    """Dekodiert einen 16-Byte-Messdatensatz (HEM-7380T & HEM-7361T haben identisches Format)."""
    if len(raw) != 16 or raw == b"\xff" * 16 or raw == b"\x00" * 16:
        return None
    sys_val = _bits_le(raw, 120, 127) + 25
    dia_val = _bits_le(raw, 112, 119)
    bpm_val = _bits_le(raw, 104, 111)
    if sys_val > 0xFA or sys_val < 50 or dia_val < 25 or dia_val > 200:
        return None
    year = _bits_le(raw, 98, 103) + 2000
    hour = _bits_le(raw, 91, 95)
    day = _bits_le(raw, 86, 90)
    month = _bits_le(raw, 82, 85)
    ihb = _bits_le(raw, 81, 81)
    mov = _bits_le(raw, 80, 80)
    second = min(_bits_le(raw, 74, 79), 59)
    minute = _bits_le(raw, 68, 73)
    if year < 2020 or year > 2035:
        return None
    try:
        dt = datetime.datetime(year, month, day, hour, minute, second)
    except ValueError:
        return None
    return {
        "datetime": dt,
        "sys": int(sys_val),
        "dia": int(dia_val),
        "bpm": int(bpm_val) if 25 <= bpm_val <= 240 else None,
        "mov": int(mov),
        "ihb": int(ihb),
    }


def _xor_crc(buf: bytes) -> int:
    crc = 0
    for b in buf:
        crc ^= b
    return crc


class _OmronTransport:
    def __init__(self, client: BleakClient, profil: GeraeteProfil):
        self.client = client
        self.profil = profil
        self._rx_buf: List[Optional[bytes]] = [None] * 4
        self._handle_to_ch: Dict[int, int] = {}
        self._rx_event = asyncio.Event()
        self._rx_error: Optional[Exception] = None
        self.rx_type: Optional[bytes] = None
        self.rx_addr: Optional[bytes] = None
        self.rx_data: Optional[bytes] = None
        self._notify_active = False
        self._unlock_event = asyncio.Event()
        self._unlock_data: Optional[bytes] = None

    def _build_handle_map(self):
        self._handle_to_ch = {}
        for idx, uuid in enumerate(self.profil.rx_uuids):
            ch = self.client.services.get_characteristic(uuid)
            if ch is not None:
                self._handle_to_ch[ch.handle] = idx

    def _on_rx(self, char, data: bytearray):
        try:
            raw = bytes(data)
            if len(self.profil.rx_uuids) == 1:
                combined = raw
            else:
                ch_id = self._handle_to_ch[char if isinstance(char, int) else char.handle]
                self._rx_buf[ch_id] = raw
                if not self._rx_buf[0]:
                    return
                pkt_size = self._rx_buf[0][0]
                req = range((pkt_size + 15) // 16)
                for i in req:
                    if self._rx_buf[i] is None:
                        return
                combined = b"".join(self._rx_buf[i] for i in req)[:pkt_size]
                self._rx_buf = [None] * 4

            if _xor_crc(combined) != 0:
                self._rx_error = ValueError(f"RX-Prüfsummenfehler: {combined.hex()}")
                self._rx_event.set()
                return

            self.rx_type = combined[1:3]
            self.rx_addr = combined[3:5]
            exp_len = combined[5]
            if exp_len > len(combined) - 8:
                self.rx_data = b"\xff" * exp_len
            elif self.rx_type == b"\x8f\x00":
                self.rx_data = combined[6:7]
            else:
                self.rx_data = combined[6 : 6 + exp_len]
            self._rx_error = None
            self._rx_event.set()
        except Exception as exc:
            self._rx_error = exc
            self._rx_event.set()

    def _on_unlock(self, _char, data: bytearray):
        self._unlock_data = bytes(data)
        self._unlock_event.set()

    async def enable_notify(self):
        if self._notify_active:
            return
        self._build_handle_map()
        for uuid in self.profil.rx_uuids:
            await self.client.start_notify(uuid, self._on_rx)
        self._notify_active = True

    async def disable_notify(self):
        if not self._notify_active:
            return
        for uuid in self.profil.rx_uuids:
            try:
                await self.client.stop_notify(uuid)
            except Exception:
                pass
        self._notify_active = False

    async def _send_and_wait(
        self,
        cmd: bytes,
        timeout: float = 1.5,
        retries: int = 5,
        force_response: bool = False,
    ):
        single = len(self.profil.tx_uuids) == 1
        width = max(16, len(cmd)) if single else 16
        for attempt in range(1, retries + 1):
            self._rx_event.clear()
            self._rx_error = None
            rest = cmd
            ch_idx = 0
            while rest:
                chunk = rest[:width]
                rest = rest[width:]
                if single:
                    use_resp = force_response
                    try:
                        await self.client.write_gatt_char(self.profil.tx_uuids[0], chunk, response=use_resp)
                    except Exception:
                        if use_resp:
                            await self.client.write_gatt_char(self.profil.tx_uuids[0], chunk, response=False)
                        else:
                            raise
                else:
                    await self.client.write_gatt_char(self.profil.tx_uuids[ch_idx], chunk)
                ch_idx += 1
            try:
                await asyncio.wait_for(self._rx_event.wait(), timeout=timeout)
                if self._rx_error is not None:
                    raise self._rx_error
                return
            except asyncio.TimeoutError:
                log.info("  … warte auf Antwort vom X7 (Versuch %d/%d)", attempt, retries)
        raise TimeoutError("Omron-Gerät antwortet nicht (keine RX-Antwort erhalten)")

    async def unlock(self, key: bytes = STANDARD_PAIRING_KEY):
        if not self.profil.requires_unlock or not self.profil.unlock_uuid:
            return
        await self.client.start_notify(self.profil.unlock_uuid, self._on_unlock)
        try:
            self._unlock_event.clear()
            await self.client.write_gatt_char(self.profil.unlock_uuid, b"\x01" + key, response=True)
            await asyncio.wait_for(self._unlock_event.wait(), timeout=5.0)
            if not self._unlock_data or self._unlock_data[:2] != b"\x81\x00":
                raise ValueError("Entsperrschlüssel passt nicht zum Gerät (bitte neu koppeln).")
        finally:
            try:
                await self.client.stop_notify(self.profil.unlock_uuid)
            except Exception:
                pass

    async def pair_legacy(self, key: bytes = STANDARD_PAIRING_KEY):
        if not self.profil.unlock_uuid:
            return
        await self.client.start_notify(self.profil.rx_uuids[0], lambda _c, _d: None)
        await self.client.start_notify(self.profil.unlock_uuid, self._on_unlock)
        try:
            for attempt in range(10):
                self._unlock_event.clear()
                await self.client.write_gatt_char(self.profil.unlock_uuid, b"\x02" + b"\x00" * 16, response=True)
                await asyncio.wait_for(self._unlock_event.wait(), timeout=5.0)
                if self._unlock_data and self._unlock_data[:2] == b"\x82\x00":
                    break
                log.debug("Kopplungsmodus Versuch %d/10: %s", attempt + 1, (self._unlock_data or b"").hex())
                await asyncio.sleep(1.0)
            else:
                raise ValueError("Kopplungsmodus am Omron nicht erreicht – blinkt das 'P' im Display?")
            self._unlock_event.clear()
            await self.client.write_gatt_char(self.profil.unlock_uuid, b"\x00" + key, response=True)
            await asyncio.wait_for(self._unlock_event.wait(), timeout=5.0)
            if not self._unlock_data or self._unlock_data[:2] != b"\x80\x00":
                raise ValueError(f"Schlüssel konnte nicht gespeichert werden: {(self._unlock_data or b'').hex()}")
        finally:
            for u in (self.profil.unlock_uuid, self.profil.rx_uuids[0]):
                try:
                    await self.client.stop_notify(u)
                except Exception:
                    pass

    async def start_transmission(self, timeout: float = 2.0, retries: int = 5, force_response: bool = False):
        await self.enable_notify()
        await self._send_and_wait(
            bytes.fromhex("0800000000100018"),
            timeout=timeout,
            retries=retries,
            force_response=force_response,
        )
        if self.rx_type != b"\x80\x00":
            raise ValueError(f"Unerwartete Start-Antwort: {(self.rx_type or b'').hex()}")

    async def end_transmission(self):
        try:
            await self._send_and_wait(bytes.fromhex("080f000000000007"), timeout=1.5, retries=2)
        except Exception:
            pass
        finally:
            await self.disable_notify()

    async def read_block(self, address: int, size: int) -> bytes:
        hdr = bytearray(b"\x08\x01\x00")
        hdr += address.to_bytes(2, "big")
        hdr += size.to_bytes(1, "big")
        crc = _xor_crc(hdr)
        hdr += bytes([0x00, crc])
        await self._send_and_wait(bytes(hdr))
        if self.rx_type != b"\x81\x00" or self.rx_addr != address.to_bytes(2, "big"):
            raise ValueError(f"Ungültige Leseantwort für Adresse {hex(address)}")
        return self.rx_data or b""

    async def read_range(self, start_address: int, total_bytes: int) -> bytes:
        out = bytearray()
        addr = start_address
        remaining = total_bytes
        while remaining > 0:
            chunk = min(remaining, self.profil.block_size)
            out += await self.read_block(addr, chunk)
            addr += chunk
            remaining -= chunk
        return bytes(out)


async def profil_erkennen(client: BleakClient, hinweis: Optional[str] = None) -> GeraeteProfil:
    """Erkennt anhand der GATT-Dienste, ob es sich um HEM-7380T (0xFE4A) oder HEM-7361T handelt."""
    for _ in range(20):
        uuids = {s.uuid.lower() for s in client.services}
        if OMRON_FE4A_SERVICE in uuids:
            return PROFIL_HEM_7380T
        if OMRON_LEGACY_SERVICE in uuids:
            return PROFIL_HEM_7361T
        await asyncio.sleep(0.2)
    if hinweis and hinweis.lower() in PROFILE_NACH_NAME:
        return PROFILE_NACH_NAME[hinweis.lower()]
    raise OSError("Kein bekannter Omron-Bluetooth-Dienst (0xFE4A / Legacy) gefunden.")


async def geraet_koppeln(
    ziel,
    benutzer: int = 1,
    modell_hinweis: Optional[str] = None,
    timeout: float = 45.0,
) -> Tuple[str, List[Dict]]:
    """
    Stellt die einmalige Bluetooth-Kopplung her und liest in derselben Verbindung
    direkt die gespeicherten Messwerte aus.

    Auf macOS löst CoreBluetooth den OS-Kopplungsdialog nur bei einem GATT-Zugriff
    MIT Antwort (Read oder Write-With-Response) auf ein geschütztes Merkmal aus.
    """
    client = BleakClient(ziel, timeout=timeout)
    await client.connect()
    try:
        profil = await profil_erkennen(client, modell_hinweis)
        dienste = sorted({s.uuid.lower()[:8] for s in client.services})
        log.info("Erkanntes Modell: %s (Dienste: %s)", profil.modell.upper(), ", ".join(dienste))
        for svc in client.services:
            if svc.uuid.lower() == profil.service_uuid:
                chars_txt = ", ".join(f"{c.uuid[:8]}[{'/'.join(c.properties)}]" for c in svc.characteristics)
                log.info("Merkmale in %s: %s", svc.uuid[:8], chars_txt)

        tx = _OmronTransport(client, profil)
        if not profil.os_bonding_only:
            await tx.pair_legacy()
        else:
            # Bei macOS CoreBluetooth durch Read-Zugriff auf geschützte Merkmale in 0xFE4A
            # gezielt ATT Insufficient Authentication → macOS-Kopplungsdialog auslösen.
            svc = client.services.get_service(profil.service_uuid)
            if svc:
                for ch in svc.characteristics:
                    if "read" in ch.properties:
                        try:
                            log.info("Prüfe Kopplungsstatus über Merkmal %s …", ch.uuid[:8])
                            await client.read_gatt_char(ch.uuid)
                        except Exception as exc:
                            log.info("  (Hinweis %s: %s)", ch.uuid[:8], exc)

        log.info("1/3 Starte Datenübertragung …")
        # Wenn das TX-Merkmal Write-With-Response unterstützt, beim ersten Befehl erzwingen
        tx_char = client.services.get_characteristic(profil.tx_uuids[0])
        mit_antwort = bool(tx_char and "write" in tx_char.properties)
        await tx.start_transmission(timeout=4.0, retries=3, force_response=mit_antwort)

        log.info("2/3 Lese Messwerte aus dem X7-Speicher …")
        ergebnis: List[Dict] = []
        try:
            if benutzer in (1, 2) and benutzer <= len(profil.user_start_addresses):
                indizes = [benutzer - 1]
            else:
                indizes = list(range(len(profil.user_start_addresses)))

            for idx in indizes:
                start_addr = profil.user_start_addresses[idx]
                anz = profil.records_per_user[idx]
                raw_all = bytearray()
                for slot in range(anz):
                    addr = start_addr + slot * profil.record_size
                    raw_all += await tx.read_block(addr, profil.record_size)
                    if (slot + 1) % 25 == 0:
                        log.info("  … %d/%d Speicherplätze gelesen", slot + 1, anz)
                for offset in range(0, len(raw_all), profil.record_size):
                    rec = parse_record(bytes(raw_all[offset : offset + profil.record_size]))
                    if rec is not None:
                        rec["user"] = idx + 1
                        ergebnis.append(rec)
        finally:
            log.info("3/3 Beende Übertragung …")
            await tx.end_transmission()
    finally:
        try:
            if client.is_connected:
                await client.disconnect()
        except Exception:
            pass

    ergebnis.sort(key=lambda r: r["datetime"])
    return profil.modell, ergebnis


async def messungen_auslesen(
    ziel,
    benutzer: int = 1,
    modell_hinweis: Optional[str] = None,
    timeout: float = 20.0,
) -> Tuple[str, List[Dict]]:
    """
    Liest alle gespeicherten Messwerte für den angegebenen Benutzer (1, 2 oder 0 = beide).
    Gibt (modell_name, liste_von_messungen) chronologisch sortiert zurück.
    """
    client = BleakClient(ziel, timeout=timeout)
    await client.connect()
    try:
        profil = await profil_erkennen(client, modell_hinweis)
        tx = _OmronTransport(client, profil)
        await tx.unlock()
        await tx.start_transmission(timeout=3.0)
        try:
            if benutzer in (1, 2) and benutzer <= len(profil.user_start_addresses):
                indizes = [benutzer - 1]
            else:
                indizes = list(range(len(profil.user_start_addresses)))

            ergebnis: List[Dict] = []
            for idx in indizes:
                start_addr = profil.user_start_addresses[idx]
                anz = profil.records_per_user[idx]
                raw_all = await tx.read_range(start_addr, anz * profil.record_size)
                for offset in range(0, len(raw_all), profil.record_size):
                    rec = parse_record(raw_all[offset : offset + profil.record_size])
                    if rec is not None:
                        rec["user"] = idx + 1
                        ergebnis.append(rec)
        finally:
            await tx.end_transmission()
    finally:
        try:
            if client.is_connected:
                await client.disconnect()
        except Exception:
            pass

    ergebnis.sort(key=lambda r: r["datetime"])
    return profil.modell, ergebnis
