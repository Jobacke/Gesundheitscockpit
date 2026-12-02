"""
Bluetooth-LE-Treiber für das Omron X7 Smart AFib (HEM-7380T1 / WLD3.0) und
ältere X7/M7-Modelle (HEM-7361T).

Arbeitet direkt mit bleak auf macOS (CoreBluetooth) ohne globalen Zustand.
Implementiert für HEM-7380T1 zusätzlich:
  - Stateless Token-Handshake (0x11 / 0x91) auf b305b680
  - Settings-Mirror Pairing-Commit (0x0054 Index + Slot + 0x0080 Uhrzeit),
    den WLD3.0-Geräte zwingend benötigen, um die Bluetooth-Kopplung dauerhaft
    zu speichern und nach dem Abschalten wieder anzunehmen (verhindert HCI 0x06 /
    macOS CoreBluetooth Code 14 „Peer removed pairing information“).
"""

import asyncio
import datetime
import logging
import secrets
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
UNLOCK_UUID = "b305b680-aee7-11e1-a730-0002a5d5c51b"
STANDARD_PAIRING_KEY = bytearray.fromhex("deadbeaf12341234deadbeaf12341234")


@dataclass(frozen=True)
class PairingCommitConfig:
    settings_read_address: int
    settings_write_address: int
    time_sync_start: int
    time_sync_end: int
    index_size: int
    slot_offset: int
    slot_size: int
    unread_clears: Tuple[Tuple[int, int, int], ...]


@dataclass(frozen=True)
class GeraeteProfil:
    modell: str
    service_uuid: str
    rx_uuids: Tuple[str, ...]
    tx_uuids: Tuple[str, ...]
    unlock_uuid: Optional[str]
    unlock_mode: str  # "token" (WLD3.0 0x11/0x91) | "legacy" (0x01+key) | "none"
    os_bonding_only: bool
    user_start_addresses: Tuple[int, ...]
    records_per_user: Tuple[int, ...]
    record_size: int = 0x10
    block_size: int = 0x10
    pairing_commit: Optional[PairingCommitConfig] = None


PROFIL_HEM_7380T = GeraeteProfil(
    modell="hem-7380t",
    service_uuid=OMRON_FE4A_SERVICE,
    rx_uuids=("49123040-aee8-11e1-a74d-0002a5d5c51b",),
    tx_uuids=("db5b55e0-aee7-11e1-965e-0002a5d5c51b",),
    unlock_uuid=UNLOCK_UUID,
    unlock_mode="token",
    os_bonding_only=True,
    user_start_addresses=(0x01C4, 0x0804),
    records_per_user=(100, 100),
    block_size=0x10,
    pairing_commit=PairingCommitConfig(
        settings_read_address=0x0010,
        settings_write_address=0x0054,
        time_sync_start=0x2C,
        time_sync_end=0x3C,
        index_size=0x18,
        slot_offset=0x18,
        slot_size=10,
        unread_clears=(
            (0x04, 2, 0x8000),
            (0x06, 2, 0x8000),
            (0x11, 1, 0x80),
            (0x13, 1, 0x80),
            (0x15, 1, 0x80),
            (0x17, 1, 0x80),
        ),
    ),
)

PROFIL_HEM_7361T = GeraeteProfil(
    modell="hem-7361t",
    service_uuid=OMRON_LEGACY_SERVICE,
    rx_uuids=tuple(LEGACY_RX_UUIDS),
    tx_uuids=tuple(LEGACY_TX_UUIDS),
    unlock_uuid=UNLOCK_UUID,
    unlock_mode="legacy",
    os_bonding_only=False,
    user_start_addresses=(0x0098, 0x06D8),
    records_per_user=(100, 100),
    block_size=0x10,
    pairing_commit=None,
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


def build_clock_block(tail: bytes, now: datetime.datetime, size: int = 16) -> bytes:
    """Stempelt den Uhrzeit-Spiegelblock mit der aktuellen Ortszeit und Prüfsumme."""
    if len(tail) < size or size < 16:
        raise ValueError(f"Ungültiger Uhrzeitblock (Länge {len(tail)} < {size})")
    block = bytearray(tail[:size])
    checksum_at = size - 2
    block[4] |= 1
    block[8:14] = bytes(
        (now.year - 2000, now.month, now.day, now.hour, now.minute, now.second)
    )
    block[checksum_at] = sum(block[:checksum_at]) & 0xFF
    return bytes(block)


def build_registration_head(head: bytes, cfg: PairingCommitConfig, step_slot: bool = True) -> bytes:
    """
    Erzeugt den Settings-Spiegelblock für 0x0054:
      - setzt alle Unread-Counter im Index-Bereich zurück
      - zählt bei step_slot=True den Transferzähler im Benutzer-Slot (+4, u32 LE) hoch
        und berechnet die additive Prüfsumme (slot_size - 2) neu.
    """
    head_size = cfg.slot_offset + cfg.slot_size
    if len(head) < head_size:
        raise ValueError(f"Settings-Bereich zu kurz ({len(head)} < {head_size})")
    block = bytearray(head[:head_size])
    for offset, width, idle in cfg.unread_clears:
        block[offset : offset + width] = idle.to_bytes(width, "little")

    slot = cfg.slot_offset
    slot_size = cfg.slot_size
    if step_slot and block[slot : slot + 2] != b"\xff\xff":
        count_at = slot + 4
        count = int.from_bytes(block[count_at : count_at + 4], "little")
        block[count_at : count_at + 4] = ((count + 1) & 0xFFFFFFFF).to_bytes(4, "little")
        block[slot + slot_size - 2] = sum(block[slot : slot + slot_size - 2]) & 0xFF
    return bytes(block)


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
        self._unlock_notify_active = False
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
        if self._notify_active:
            for uuid in self.profil.rx_uuids:
                try:
                    await self.client.stop_notify(uuid)
                except Exception:
                    pass
            self._notify_active = False
        if self._unlock_notify_active and self.profil.unlock_uuid:
            try:
                await self.client.stop_notify(self.profil.unlock_uuid)
            except Exception:
                pass
            self._unlock_notify_active = False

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

    async def token_unlock(self):
        """WLD3.0 Token-Handshake (0x11 + 4 Nonce-Bytes + 15×0x00 → 0x91 0x00 + Echo) auf b305b680."""
        if not self.profil.unlock_uuid:
            return
        if self.client.services.get_characteristic(self.profil.unlock_uuid) is None:
            return
        # Offizielle Reihenfolge: erst RX-Notify, dann Unlock-Notify aktivieren (und abonniert lassen)
        await self.enable_notify()
        if not self._unlock_notify_active:
            await self.client.start_notify(self.profil.unlock_uuid, self._on_unlock)
            self._unlock_notify_active = True
            await asyncio.sleep(0.15)

        token = secrets.token_bytes(4)
        pkt = b"\x11" + token + b"\x00" * 15
        for use_resp in (False, True):
            self._unlock_event.clear()
            try:
                await self.client.write_gatt_char(self.profil.unlock_uuid, pkt, response=use_resp)
                await asyncio.wait_for(self._unlock_event.wait(), timeout=3.0)
                resp = self._unlock_data or b""
                if len(resp) >= 6 and resp[0] == 0x91 and resp[1] == 0x00 and resp[2:6] == token:
                    log.info("  ✓ WLD3.0 Token-Handshake bestätigt (0x91)")
                    return
                log.debug("Token-Antwort unerwartet: %s", resp.hex())
                return
            except asyncio.TimeoutError:
                if use_resp:
                    log.debug("Token-Handshake ohne Antwort – fahre fort")
            except Exception as exc:
                log.debug("Token-Handshake Hinweis: %s", exc)

    async def unlock(self, key: bytes = STANDARD_PAIRING_KEY):
        if self.profil.unlock_mode == "token":
            await self.token_unlock()
            return
        if self.profil.unlock_mode != "legacy" or not self.profil.unlock_uuid:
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

    async def write_block(self, address: int, data: bytes):
        cmd = bytearray()
        cmd += (len(data) + 8).to_bytes(1, "big")
        cmd += b"\x01\xc0"
        cmd += address.to_bytes(2, "big")
        cmd += len(data).to_bytes(1, "big")
        cmd += data
        crc = _xor_crc(cmd)
        cmd += bytes([0x00, crc])
        await self._send_and_wait(bytes(cmd), timeout=2.5, retries=3)
        if self.rx_type != b"\x81\xc0" or self.rx_addr != address.to_bytes(2, "big"):
            raise ValueError(f"Ungültige Schreibantwort für Adresse {hex(address)}: {(self.rx_type or b'').hex()}")

    async def read_range(self, start_address: int, total_bytes: int, block_size: Optional[int] = None) -> bytes:
        bs = block_size or self.profil.block_size
        out = bytearray()
        addr = start_address
        remaining = total_bytes
        while remaining > 0:
            chunk = min(remaining, bs)
            out += await self.read_block(addr, chunk)
            addr += chunk
            remaining -= chunk
        return bytes(out)

    async def commit_settings_mirror(self, is_pairing: bool):
        """
        Schreibt den Settings-Spiegel (Index + Benutzer-Slot + Uhrzeit) vor dem
        080f-Abschluss zurück.
        Bei HEM-7380T1 (WLD3.0) zwingend nötig, damit das X7:
          1. die neue Bluetooth-Kopplung dauerhaft im Flash speichert (kein Code 14 mehr!),
          2. die Unread-Zähler zurücksetzt (hört nach Übertragung sofort auf zu funken!),
          3. die interne Uhrzeit synchron hält.
        """
        cfg = self.profil.pairing_commit
        if cfg is None:
            return
        try:
            head_raw = await self.read_range(cfg.settings_read_address, cfg.time_sync_start, block_size=0x10)
            if is_pairing:
                head_write = build_registration_head(head_raw, cfg, step_slot=True)
                await self.write_block(cfg.settings_write_address, head_write)
                log.info("  ✓ Kopplungs-Spiegel geschrieben (0x%04X, %d Bytes)", cfg.settings_write_address, len(head_write))
            else:
                # Bei regulärem Abruf nur Index-Region (Unread-Zähler zurücksetzen) spiegeln
                idx_block = bytearray(head_raw[: cfg.index_size])
                for offset, width, idle in cfg.unread_clears:
                    idx_block[offset : offset + width] = idle.to_bytes(width, "little")
                await self.write_block(cfg.settings_write_address, bytes(idx_block))

            clock_size = cfg.time_sync_end - cfg.time_sync_start
            clock_read_len = max(clock_size, cfg.index_size)
            tail_raw = await self.read_range(cfg.settings_read_address + cfg.time_sync_start, clock_read_len, block_size=0x10)
            clock_write = build_clock_block(tail_raw, datetime.datetime.now(), size=clock_size)
            await self.write_block(cfg.settings_write_address + cfg.time_sync_start, clock_write)
            log.info("  ✓ Uhrzeit & Abschluss-Spiegel geschrieben (0x%04X)", cfg.settings_write_address + cfg.time_sync_start)
        except Exception as exc:
            log.warning("Settings-Spiegel konnte nicht geschrieben werden (Messwerte sind trotzdem gesichert): %s", exc)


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
    Stellt die dauerhafte Bluetooth-Kopplung her:
      1. Löst auf macOS CoreBluetooth das OS-Bonding über b305b680 aus
      2. Führt den WLD3.0 Token-Handshake (0x11/0x91) aus
      3. Liest die gespeicherten Messwerte aus
      4. Schreibt den Settings-Spiegel (0x0054 + 0x0080), damit das X7 die
         Kopplung dauerhaft im Flash speichert (Display zeigt OK / Quadrat!)
    """
    client = BleakClient(ziel, timeout=timeout)
    await client.connect()
    try:
        profil = await profil_erkennen(client, modell_hinweis)
        dienste = sorted({s.uuid.lower()[:8] for s in client.services})
        log.info("Erkanntes Modell: %s (Dienste: %s)", profil.modell.upper(), ", ".join(dienste))

        tx = _OmronTransport(client, profil)
        if not profil.os_bonding_only:
            await tx.pair_legacy()
        else:
            # Auf macOS CoreBluetooth durch Read-Zugriff auf b305b680 gezielt OS-Bonding auslösen
            if profil.unlock_uuid and client.services.get_characteristic(profil.unlock_uuid):
                try:
                    log.info("1/4 Löse macOS-Bluetooth-Kopplung über %s aus …", profil.unlock_uuid[:8])
                    await client.read_gatt_char(profil.unlock_uuid)
                except Exception as exc:
                    log.info("  (Hinweis %s: %s)", profil.unlock_uuid[:8], exc)
            await tx.unlock()

        log.info("2/4 Starte Datenübertragung …")
        await tx.start_transmission(timeout=4.0, retries=3)

        log.info("3/4 Lese Messwerte aus dem X7-Speicher …")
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

            log.info("4/4 Speichere Kopplung dauerhaft im X7 & beende Übertragung …")
            await tx.commit_settings_mirror(is_pairing=True)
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


async def messungen_auslesen(
    ziel,
    benutzer: int = 1,
    modell_hinweis: Optional[str] = None,
    timeout: float = 20.0,
) -> Tuple[str, List[Dict]]:
    """
    Liest alle gespeicherten Messwerte für den angegebenen Benutzer (1, 2 oder 0 = beide)
    und setzt anschließend den Unread-Spiegel zurück, damit das X7 die Übertragung als
    erledigt markiert.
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

            await tx.commit_settings_mirror(is_pairing=False)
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
