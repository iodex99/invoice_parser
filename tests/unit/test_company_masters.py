"""Masters added by hand after the client's Tally file was read."""

from __future__ import annotations

from datetime import UTC, datetime

import pytest

pytest.importorskip("local_api")

from local_api.company_masters import AddedMasterIn, MasterError, clean_added, known_names, prune_added
from tally_templates.masters import missing_masters

NOW = datetime(2026, 12, 17, 6, 30, tzinfo=UTC)
FILE = {"imported_at": "2026-12-10T10:00:00+00:00", "names": {"Ledger": ["CGST", "Purchase @18%"], "Unit": ["Nos"]}}


def test_added_names_count_only_for_kinds_the_file_recorded() -> None:
    added = [{"kind": "Ledger", "name": "Courier Charges"}, {"kind": "Godown", "name": "Bhiwandi"}]
    known = known_names(FILE, added)
    assert known["Ledger"] == ["CGST", "Purchase @18%", "Courier Charges"]
    assert "Godown" not in known  # the file did not record godowns: they stay unchecked, not all "missing"
    need = {"Ledger": ["courier charges", "Round Off"], "Godown": ["Main Location"]}
    assert missing_masters(need, known) == {"Ledger": ["Round Off"]}
    assert known_names(None, added) == {}


def test_clean_keeps_when_an_entry_was_added_and_drops_names_the_file_has() -> None:
    old = [{"kind": "Ledger", "name": "Courier Charges", "added_at": "2026-12-11T09:00:00+00:00", "added_by": "u1"}]
    out = clean_added(
        [AddedMasterIn(name="courier charges "), AddedMasterIn(name="cgst"), AddedMasterIn(kind="Unit", name="Box")],
        existing=old,
        file_names=FILE["names"],
        user_id="u2",
        now=NOW,
    )
    assert [(e["kind"], e["name"], e["added_at"], e["added_by"]) for e in out] == [
        ("Ledger", "courier charges", "2026-12-11T09:00:00+00:00", "u1"),
        ("Unit", "Box", NOW.isoformat(), "u2"),
    ]
    with pytest.raises(MasterError):
        clean_added([AddedMasterIn(name="Bad\tname")], existing=None, file_names=None, user_id="u", now=NOW)


def test_a_new_file_takes_over_the_names_it_holds() -> None:
    added = [{"kind": "Ledger", "name": "CGST"}, {"kind": "Ledger", "name": "Courier Charges"}]
    assert prune_added(added, FILE["names"]) == [{"kind": "Ledger", "name": "Courier Charges"}]


def test_an_edited_entry_keeps_when_it_was_added_but_a_date_cannot_be_made_up() -> None:
    old = [{"kind": "Ledger", "name": "Patel Hardware", "added_at": "2026-12-11T09:00:00+00:00", "added_by": "u1"}]
    renamed = AddedMasterIn(name="Patel Hardware Stores", added_at="2026-12-11T09:00:00+00:00")
    made_up = AddedMasterIn(name="Mehta Traders", added_at="2020-01-01T00:00:00+00:00")
    out = clean_added([renamed, made_up], existing=old, file_names=None, user_id="u2", now=NOW)
    assert [(e["name"], e["added_at"], e["added_by"]) for e in out] == [
        ("Patel Hardware Stores", "2026-12-11T09:00:00+00:00", "u1"),
        ("Mehta Traders", NOW.isoformat(), "u2"),
    ]
