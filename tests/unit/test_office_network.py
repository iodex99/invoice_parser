"""The Wi-Fi name shown with the phone QR code: reading netsh output, the cache, and failing quietly."""

from __future__ import annotations

import platform

import pytest

pytest.importorskip("local_api")

from local_api import office_network as on

NETSH_ONE = """
There is 1 interface on the system:

    Name                   : Wi-Fi
    Description            : Realtek 8821CE Wireless LAN 802.11ac PCI-E NIC
    State                  : connected
    SSID                   : Sharma & Co Office
    AP BSSID               : b2:8b:92:d3:f9:68
    Profile                : Sharma & Co Office

    Hosted network status  : Not available
"""

# Another language: only "SSID" keeps its English label. Two adapters; ours is the second.
NETSH_TWO = (
    "\r\nSystem enthält 2 Schnittstellen:\r\n\r\n"
    "    Name                   : WLAN\r\n    Status                 : Verbunden\r\n"
    "    SSID                   : Gast\r\n    AP BSSID               : 00:11:22:33:44:55\r\n\r\n"
    "    Name                   : WLAN 2\r\n    Status                 : Verbunden\r\n"
    "    SSID                   : Buero-5G\r\n    AP BSSID               : 66:77:88:99:aa:bb\r\n\r\n"
)

NETSH_NO_LOCATION = """
Network shell commands need location permission to access WLAN information. Turn on Location services.
"""

NETSH_DISCONNECTED = """
There is 1 interface on the system:

    Name                   : Wi-Fi
    State                  : disconnected
"""


def test_reads_the_wifi_name_of_a_single_adapter() -> None:
    assert on.ssid_from_netsh(NETSH_ONE, "Wi-Fi") == "Sharma & Co Office"
    # the adapter's own name did not match, but there is only one Wi-Fi: that is it
    assert on.ssid_from_netsh(NETSH_ONE, "Wireless") == "Sharma & Co Office"


def test_picks_the_adapter_by_name_in_any_language() -> None:
    assert on.ssid_from_netsh(NETSH_TWO, "WLAN 2") == "Buero-5G"
    assert on.ssid_from_netsh(NETSH_TWO, "WLAN") == "Gast"
    # two Wi-Fi networks and neither is ours: no guess
    assert on.ssid_from_netsh(NETSH_TWO, "Ethernet") is None


def test_nothing_when_windows_withholds_or_has_no_name() -> None:
    assert on.ssid_from_netsh(NETSH_NO_LOCATION, "Wi-Fi") is None
    assert on.ssid_from_netsh(NETSH_DISCONNECTED, "Wi-Fi") is None
    assert on.ssid_from_netsh("", "Wi-Fi") is None


def test_names_are_trimmed_and_kept_printable() -> None:
    assert on.clean_name("  Office\x07 WiFi \r\n") == "Office WiFi"
    assert on.clean_name("x" * 200) == "x" * 64
    assert on.clean_name("   ") is None
    assert on.clean_name(None) is None


def test_lookup_never_raises_for_odd_addresses() -> None:
    for address in ("not-an-address", "203.0.113.9", "192.168.254.254"):
        assert on.lookup(address) is None


@pytest.mark.skipif(platform.system() == "Windows", reason="checks the non-Windows path")
def test_off_windows_there_is_no_name() -> None:
    assert on.lookup("192.168.1.20") is None


def test_cache_asks_windows_once_a_minute(monkeypatch: pytest.MonkeyPatch) -> None:
    calls: list[str] = []

    def fake(address: str) -> str | None:
        calls.append(address)
        return "Office"

    clock = [1000.0]
    monkeypatch.setattr(on, "lookup", fake)
    monkeypatch.setattr(on.time, "monotonic", lambda: clock[0])
    cache = on.WifiNameCache(ttl=60)
    assert cache.get("192.168.1.20") == "Office"
    clock[0] += 30
    assert cache.get("192.168.1.20") == "Office"
    assert calls == ["192.168.1.20"]
    clock[0] += 31
    assert cache.get("192.168.1.20") == "Office"
    assert calls == ["192.168.1.20", "192.168.1.20"]
