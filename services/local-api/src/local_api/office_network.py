"""The Wi-Fi name of the phone capture address, so the desktop can tell people which Wi-Fi to join.

The phone has to reach the server's office-network address (``IP_CAPTURE_HOST``). When that address belongs to a
Wi-Fi adapter, its Wi-Fi name is the most useful thing to tell the person holding the phone. Windows is asked
locally: the adapter list (``GetAdaptersAddresses``), then ``netsh wlan show interfaces`` for the name. Newer
Windows versions hide the name from ``netsh`` unless location access is on; the adapter's network profile name,
which Windows sets to the Wi-Fi name when it first joins, is used then. Nothing is sent anywhere, and the name is
never stored or written to the audit log. When the address is not on Wi-Fi, or nothing can be found, the answer
is ``None`` and the desktop keeps its general wording.
"""

from __future__ import annotations

import ctypes
import ipaddress
import os
import platform
import re
import subprocess
import threading
import time
from dataclasses import dataclass
from pathlib import Path

CACHE_SECONDS = 60.0
_TIMEOUT = 8.0
_MAX_NAME = 64  # an SSID is at most 32 bytes; profile names can be a little longer

_IF_TYPE_WIFI = 71  # IF_TYPE_IEEE80211
_AF_INET, _AF_INET6 = 2, 23
_ERROR_BUFFER_OVERFLOW = 111
_GAA_SKIP_EXTRAS = 0x2 | 0x4 | 0x8  # no anycast, multicast or DNS server lists


@dataclass(frozen=True)
class Adapter:
    index: int
    alias: str
    if_type: int


def _system_exe(*parts: str) -> str:
    # the system copy, not whatever a PATH entry might shadow it with
    root = os.environ.get("SYSTEMROOT") or r"C:\Windows"
    return str(Path(root, "System32", *parts))


def clean_name(name: str | None) -> str | None:
    if not name:
        return None
    name = "".join(ch for ch in name if ch.isprintable()).strip()
    return name[:_MAX_NAME] or None


# ------------------------------------------------------------------------------------------ the adapter
class _SocketAddress(ctypes.Structure):
    _fields_ = (("lpSockaddr", ctypes.c_void_p), ("iSockaddrLength", ctypes.c_int))


class _Unicast(ctypes.Structure):
    pass


_Unicast._fields_ = (
    ("Length", ctypes.c_ulong),
    ("Flags", ctypes.c_ulong),
    ("Next", ctypes.POINTER(_Unicast)),
    ("Address", _SocketAddress),
)


class _AdapterAddresses(ctypes.Structure):
    """The leading fields of IP_ADAPTER_ADDRESSES; Windows fills the rest, which is not read."""


_AdapterAddresses._fields_ = (
    ("Length", ctypes.c_ulong),
    ("IfIndex", ctypes.c_ulong),
    ("Next", ctypes.POINTER(_AdapterAddresses)),
    ("AdapterName", ctypes.c_char_p),
    ("FirstUnicastAddress", ctypes.POINTER(_Unicast)),
    ("FirstAnycastAddress", ctypes.c_void_p),
    ("FirstMulticastAddress", ctypes.c_void_p),
    ("FirstDnsServerAddress", ctypes.c_void_p),
    ("DnsSuffix", ctypes.c_wchar_p),
    ("Description", ctypes.c_wchar_p),
    ("FriendlyName", ctypes.c_wchar_p),
    ("PhysicalAddress", ctypes.c_ubyte * 8),
    ("PhysicalAddressLength", ctypes.c_ulong),
    ("Flags", ctypes.c_ulong),
    ("Mtu", ctypes.c_ulong),
    ("IfType", ctypes.c_ulong),
)


def _address(sa: _SocketAddress) -> ipaddress.IPv4Address | ipaddress.IPv6Address | None:
    if not sa.lpSockaddr:
        return None
    family = ctypes.c_ushort.from_address(sa.lpSockaddr).value
    raw = ctypes.string_at(sa.lpSockaddr, max(sa.iSockaddrLength, 0))
    if family == _AF_INET and len(raw) >= 8:
        return ipaddress.IPv4Address(raw[4:8])
    if family == _AF_INET6 and len(raw) >= 24:
        return ipaddress.IPv6Address(raw[8:24])
    return None


def adapter_for(address: str) -> Adapter | None:
    """The network adapter holding ``address`` on this computer (Windows only)."""
    try:
        wanted = ipaddress.ip_address(address)
    except ValueError:
        return None
    get = ctypes.WinDLL("iphlpapi").GetAdaptersAddresses  # type: ignore[attr-defined,unused-ignore]
    size = ctypes.c_ulong(16 * 1024)
    for _ in range(4):
        buf = ctypes.create_string_buffer(size.value)
        rc = get(0, _GAA_SKIP_EXTRAS, None, buf, ctypes.byref(size))
        if rc == _ERROR_BUFFER_OVERFLOW:
            continue
        if rc != 0:
            return None
        node = ctypes.cast(buf, ctypes.POINTER(_AdapterAddresses))
        while node:
            a = node.contents
            uni = a.FirstUnicastAddress
            while uni:
                if _address(uni.contents.Address) == wanted:
                    return Adapter(int(a.IfIndex), a.FriendlyName or "", int(a.IfType))
                uni = uni.contents.Next
            node = a.Next
        return None
    return None


# ------------------------------------------------------------------------------------------ its Wi-Fi name
_SSID = re.compile(r"^\s*SSID\s*:\s*(.*?)\s*$")


def ssid_from_netsh(output: str, alias: str) -> str | None:
    """The Wi-Fi name of the adapter called ``alias`` in ``netsh wlan show interfaces`` output.

    netsh words its labels in the server's language, except ``SSID``; the adapter is found by its name appearing
    as a value in its block, so a server in another language still works. A server with one Wi-Fi adapter is the
    usual case, so when the adapter cannot be matched and there is only one Wi-Fi name, that one is taken."""
    found: list[tuple[bool, str]] = []
    for block in re.split(r"\r?\n[ \t]*\r?\n", output):
        lines = block.splitlines()
        ssids = [m.group(1) for line in lines if (m := _SSID.match(line))]
        if not ssids or not ssids[0]:
            continue
        ours = bool(alias) and any(line.split(":", 1)[1].strip() == alias for line in lines if ":" in line)
        found.append((ours, ssids[0]))
    mine = [s for ours, s in found if ours]
    if mine:
        return clean_name(mine[0])
    if len(found) == 1:
        return clean_name(found[0][1])
    return None


def _run(cmd: list[str]) -> str | None:
    try:
        res = subprocess.run(
            cmd,
            capture_output=True,
            timeout=_TIMEOUT,
            check=False,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
    except (OSError, subprocess.TimeoutExpired):
        return None
    if res.returncode != 0:
        return None
    return res.stdout.decode("utf-8", errors="replace")


def _profile_name(index: int) -> str | None:
    """The network profile name Windows gave this adapter's connection: the Wi-Fi name unless renamed."""
    script = (
        "[Console]::OutputEncoding = [Text.Encoding]::UTF8; "
        f"(Get-NetConnectionProfile -InterfaceIndex {int(index)} -ErrorAction SilentlyContinue | "
        "Select-Object -First 1).Name"
    )
    ps = _system_exe("WindowsPowerShell", "v1.0", "powershell.exe")
    out = _run([ps, "-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script])
    return clean_name(out.lstrip("\ufeff")) if out else None


def lookup(address: str) -> str | None:
    """The Wi-Fi name of the adapter holding ``address``, or None. Never raises."""
    if platform.system() != "Windows":
        return None
    try:
        adapter = adapter_for(address)
    except (OSError, ValueError):
        return None
    if adapter is None or adapter.if_type != _IF_TYPE_WIFI:
        return None
    netsh = _run([_system_exe("netsh.exe"), "wlan", "show", "interfaces"])
    return (ssid_from_netsh(netsh, adapter.alias) if netsh else None) or _profile_name(adapter.index)


class WifiNameCache:
    """Asks Windows at most once a minute per address: the dialog asks each time it opens."""

    def __init__(self, ttl: float = CACHE_SECONDS) -> None:
        self._ttl = ttl
        self._lock = threading.Lock()
        self._entries: dict[str, tuple[float, str | None]] = {}

    def get(self, address: str) -> str | None:
        with self._lock:
            hit = self._entries.get(address)
            if hit and time.monotonic() - hit[0] < self._ttl:
                return hit[1]
            found = lookup(address)
            self._entries[address] = (time.monotonic(), found)
            return found


wifi_names = WifiNameCache()
