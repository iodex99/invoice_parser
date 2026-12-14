"""Many people at once: the Users template (Excel or CSV), reading a filled-in copy, and checking the rows.

Reading a file changes nothing. The Firm Admin sees every row and its problems on screen, then creates them all with
``POST /api/users/bulk``, which checks every row again and creates all of them or none."""

from __future__ import annotations

import csv
import difflib
import io
import re
import secrets
import zipfile
from dataclasses import dataclass, field
from datetime import date, datetime
from typing import Any

from openpyxl import Workbook, load_workbook
from openpyxl.styles import Alignment, Font, PatternFill
from openpyxl.worksheet.datavalidation import DataValidation
from sqlalchemy import select
from sqlalchemy.orm import Session as DbSession

from .db import Company, User
from .routes_auth import USERNAME_PATTERN
from .security import Role, password_problems

MAX_BYTES = 2 * 1024 * 1024
MAX_UNPACKED_BYTES = 40 * 1024 * 1024  # an .xlsx is a zip: refuse one that unpacks to far more than a sheet of names
MAX_ROWS = 200
TEMPLATE_ROWS = 500  # rows with the Role and Two-step lists in the Excel template

COLUMNS = ("Username", "Full name", "Role", "Companies", "Temporary password", "Require two-step")
# header text (lower case, letters and digits only) -> field
_HEADERS = {
    "username": "username",
    "userid": "username",
    "login": "username",
    "fullname": "display_name",
    "name": "display_name",
    "displayname": "display_name",
    "role": "role",
    "companies": "companies",
    "company": "companies",
    "temporarypassword": "password",
    "password": "password",
    "requiretwostep": "totp",
    "twostep": "totp",
    "twostepsignin": "totp",
    "2fa": "totp",
}
_ROLES = {
    "": Role.USER,
    "user": Role.USER,
    "staff": Role.USER,
    "firmadmin": Role.FIRM_ADMIN,
    "admin": Role.FIRM_ADMIN,
}
_YES = {"yes", "y", "true", "1", "required"}
_NO = {"", "no", "n", "false", "0", "optional"}
_ALL = {"all", "allcompanies", "every", "everycompany"}
_USERNAME = re.compile(USERNAME_PATTERN)
_PASSWORD_LETTERS = "abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789"  # noqa: S105 - the letters a made-up password uses (no 0/O, 1/l/I), not a password

README = (
    "How to fill in the Users sheet",
    "",
    "One person per row. Leave rows you do not need empty. At most 200 people per file.",
    "Username: lowercase, 3 to 64 characters: letters, digits, dot, dash or underscore. Example: priya.shah",
    "Full name: as it should appear in the app. Example: Priya Shah",
    "Role: User (does the daily work) or Firm Admin (also users, licence, backups, audit log). Empty means User.",
    "Companies: the client companies a User works on, exactly as named on the Companies sheet, separated by ; "
    "(semicolon). Write All for every company. A Firm Admin sees every company: leave it empty.",
    "Temporary password: leave it empty and the app makes one, shown once after the users are created. "
    "If you type one, use at least 10 characters, and delete this file afterwards.",
    "Require two-step: Yes or No. Empty means No.",
    "",
    "Everyone must change the temporary password at first sign-in.",
    "Save as Excel workbook (.xlsx) or CSV, then choose the file under Users, Add several users.",
    "Nothing is created until you have checked every row on screen and pressed Create.",
)


class UserImportError(ValueError):
    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code


# ------------------------------------------------------------------------------------------ template
def _text_cell(ws: Any, row: int, col: int, value: str) -> None:
    cell = ws.cell(row=row, column=col, value=value)
    cell.data_type = "s"  # a company called "=..." stays text, never a formula


def template_xlsx(company_names: list[str]) -> bytes:
    wb = Workbook()
    ws = wb.active
    assert ws is not None
    ws.title = "Users"
    head = Font(bold=True, color="FFFFFF")
    fill = PatternFill("solid", fgColor="4F46E5")
    for i, name in enumerate(COLUMNS, start=1):
        c = ws.cell(row=1, column=i, value=name)
        c.font = head
        c.fill = fill
        c.alignment = Alignment(vertical="center")
    for letter, width in zip("ABCDEF", (22, 28, 14, 60, 22, 18), strict=True):
        ws.column_dimensions[letter].width = width
    ws.freeze_panes = "A2"
    roles = DataValidation(type="list", formula1='"User,Firm Admin"', allow_blank=True)
    roles.error, roles.errorTitle = "Choose User or Firm Admin.", "Role"
    yes_no = DataValidation(type="list", formula1='"Yes,No"', allow_blank=True)
    yes_no.error, yes_no.errorTitle = "Choose Yes or No.", "Require two-step"
    ws.add_data_validation(roles)
    ws.add_data_validation(yes_no)
    roles.add(f"C2:C{TEMPLATE_ROWS + 1}")
    yes_no.add(f"F2:F{TEMPLATE_ROWS + 1}")
    for row in range(2, TEMPLATE_ROWS + 2):  # text, so 0012 or a long number stays as typed
        for col in (1, 5):
            ws.cell(row=row, column=col).number_format = "@"

    cs = wb.create_sheet("Companies")
    cs.cell(row=1, column=1, value="Company name").font = Font(bold=True)
    cs.column_dimensions["A"].width = 60
    for r, name in enumerate(company_names, start=2):
        _text_cell(cs, r, 1, name)
    if not company_names:
        cs.cell(row=2, column=1, value="(No companies yet. Add them under Companies first.)")

    rm = wb.create_sheet("Read me")
    rm.column_dimensions["A"].width = 120
    for r, line in enumerate(README, start=1):
        c = rm.cell(row=r, column=1, value=line)
        c.alignment = Alignment(wrap_text=True)
        if r == 1:
            c.font = Font(bold=True, size=13)
    out = io.BytesIO()
    wb.save(out)
    return out.getvalue()


def template_csv() -> bytes:
    out = io.StringIO()
    csv.writer(out, lineterminator="\r\n").writerow(COLUMNS)
    return ("﻿" + out.getvalue()).encode("utf-8")  # the mark makes Excel read it as UTF-8


# ------------------------------------------------------------------------------------------ reading
def _cell_text(v: Any) -> str:
    if v is None:
        return ""
    if isinstance(v, bool):
        return "yes" if v else "no"
    if isinstance(v, float) and v.is_integer():
        return str(int(v))
    if isinstance(v, datetime | date):
        return v.isoformat()
    return str(v).strip()


def _xlsx_rows(raw: bytes) -> list[tuple[int, list[str]]]:
    try:
        with zipfile.ZipFile(io.BytesIO(raw)) as z:
            if sum(i.file_size for i in z.infolist()) > MAX_UNPACKED_BYTES:
                raise UserImportError(
                    "too_large", "The workbook is too large. Keep only the Users sheet and try again."
                )
        wb = load_workbook(io.BytesIO(raw), read_only=True, data_only=True)
    except UserImportError:
        raise
    except Exception as e:  # a damaged or password-protected workbook
        raise UserImportError("unreadable", "This Excel file could not be read. Save it again as .xlsx or CSV.") from e
    try:
        ws = wb["Users"] if "Users" in wb.sheetnames else wb.worksheets[0]
        rows: list[tuple[int, list[str]]] = []
        for n, values in enumerate(ws.iter_rows(values_only=True), start=1):
            cells = [_cell_text(v) for v in values[:20]]
            if any(cells):  # the template's formatted but empty rows do not count
                rows.append((n, cells))
                if len(rows) > MAX_ROWS + 1:
                    break
        return rows
    finally:
        wb.close()


def _csv_rows(raw: bytes) -> list[tuple[int, list[str]]]:
    for enc in ("utf-8-sig", "cp1252"):
        try:
            text = raw.decode(enc)
            break
        except UnicodeDecodeError:
            continue
    else:  # pragma: no cover - cp1252 decodes nearly anything
        raise UserImportError("unreadable", "This file could not be read. Save it as CSV (UTF-8) or .xlsx.")
    if "\x00" in text:
        raise UserImportError("unreadable", "This is not a CSV file. Save it as CSV (UTF-8) or .xlsx.")
    first = text.split("\n", 1)[0]
    delimiter = max((",", ";", "\t"), key=first.count)
    rows: list[tuple[int, list[str]]] = []
    for n, values in enumerate(csv.reader(io.StringIO(text), delimiter=delimiter), start=1):
        cells = [v.strip() for v in values[:20]]
        if any(cells):
            rows.append((n, cells))
            if len(rows) > MAX_ROWS + 1:
                break
    return rows


def _key(header: str) -> str:
    return re.sub(r"[^a-z0-9]", "", header.lower())


@dataclass
class SheetRow:
    row: int  # the row number as the spreadsheet shows it
    values: dict[str, str] = field(default_factory=dict)


def read_sheet(raw: bytes) -> list[SheetRow]:
    """The people in a filled-in template: one entry per non-empty row, with the row number Excel shows."""
    if not raw.strip():
        raise UserImportError("empty", "The file is empty.")
    if len(raw) > MAX_BYTES:
        raise UserImportError("too_large", "The file is larger than 2 MB. Keep only the Users sheet and try again.")
    if raw.startswith(b"\xd0\xcf\x11\xe0"):
        raise UserImportError(
            "old_excel", "This is an old Excel file (.xls). Save it as Excel workbook (.xlsx) or CSV."
        )
    table = _xlsx_rows(raw) if raw.startswith(b"PK\x03\x04") else _csv_rows(raw)
    if not table:
        raise UserImportError("empty", "The file has no rows.")
    columns: dict[int, str] = {}
    for i, h in enumerate(table[0][1]):  # the first row with anything in it names the columns
        f = _HEADERS.get(_key(h))
        if f and f not in columns.values():
            columns[i] = f
    missing = [n for n, f in (("Username", "username"), ("Full name", "display_name")) if f not in columns.values()]
    if missing:
        raise UserImportError(
            "no_header",
            f"The first row must name the columns; {' and '.join(missing)} is missing. Start from the template.",
        )
    out: list[SheetRow] = []
    for n, r in table[1:]:
        values = {f: (r[i] if i < len(r) else "") for i, f in columns.items()}
        if not any(values.values()):
            continue
        out.append(SheetRow(n, values))
        if len(out) > MAX_ROWS:
            raise UserImportError("too_many", f"The file has more than {MAX_ROWS} people. Split it into smaller files.")
    if not out:
        raise UserImportError("empty", "The file has the column names but nobody under them.")
    return out


# ------------------------------------------------------------------------------------------ checking
def _name_key(name: str) -> str:
    """Names compared without case, spacing or punctuation: "Shree Ganesh Trading Co" is "Shree Ganesh Trading Co."."""
    return " ".join(re.sub(r"[^\w]+", " ", name.casefold()).split())


def new_password() -> str:
    while True:
        p = "-".join("".join(secrets.choice(_PASSWORD_LETTERS) for _ in range(4)) for _ in range(3))
        if not password_problems(p):
            return p


@dataclass
class Candidate:
    """One person to create, with everything wrong with it (nothing wrong: it can be created)."""

    row: int | None
    username: str
    display_name: str
    role: Role | None
    company_ids: list[str]
    totp_required: bool
    password: str | None  # None: the app makes one
    problems: list[str] = field(default_factory=list)


def candidates_from_sheet(db: DbSession, rows: list[SheetRow]) -> list[Candidate]:
    """Turn spreadsheet text (role words, company names, yes/no) into people; anything unclear is a problem."""
    companies = list(db.execute(select(Company)).scalars())
    by_name: dict[str, list[Company]] = {}
    for c in companies:
        by_name.setdefault(_name_key(c.name), []).append(c)
    current = [c.id for c in companies if not c.archived]
    out: list[Candidate] = []
    for r in rows:
        v = r.values
        problems: list[str] = []
        role = _ROLES.get(_key(v.get("role", "")))
        if role is None:
            problems.append(f"Role “{v.get('role')}” is not User or Firm Admin.")
        totp_word = v.get("totp", "").strip().lower()
        if totp_word not in _YES | _NO:
            problems.append(f"Require two-step “{v.get('totp')}” is not Yes or No.")
        ids: list[str] = []
        if role != Role.FIRM_ADMIN:
            for part in re.split(r"[;\n|]", v.get("companies", "")):
                name = part.strip()
                if not name:
                    continue
                if _key(name) in _ALL and _name_key(name) not in by_name:
                    ids.extend(current)
                    continue
                found = by_name.get(_name_key(name), [])
                if not found:
                    close = difflib.get_close_matches(_name_key(name), list(by_name), n=1, cutoff=0.75)
                    hint = f" Did you mean “{by_name[close[0]][0].name}”?" if close else ""
                    problems.append(f"No company is called “{name}”.{hint} Copy the name from the Companies sheet.")
                elif len(found) > 1:
                    problems.append(f"More than one company is called “{name}”. Rename one under Companies first.")
                elif found[0].archived:
                    problems.append(f"“{name}” is archived. Restore it under Companies first, or leave it out.")
                else:
                    ids.append(found[0].id)
        out.append(
            Candidate(
                row=r.row,
                username=v.get("username", "").strip().lower(),
                display_name=" ".join(v.get("display_name", "").split()),
                role=role,
                company_ids=list(dict.fromkeys(ids)),
                totp_required=totp_word in _YES,
                password=v.get("password") or None,
                problems=problems,
            )
        )
    return out


def check(db: DbSession, people: list[Candidate]) -> None:
    """Add every problem that stops a person being created: a bad or taken username, a missing name, a weak
    password or a company that no longer exists. Usernames repeated in the list are problems on each row."""
    names = [p.username for p in people if p.username]
    taken = set(db.execute(select(User.username).where(User.username.in_(names))).scalars()) if names else set()
    known = set(db.execute(select(Company.id)).scalars())
    first_at: dict[str, str] = {}
    for i, p in enumerate(people):
        where = f"row {p.row}" if p.row is not None else f"person {i + 1}"
        if not p.username:
            p.problems.append("Username is empty.")
        elif not _USERNAME.match(p.username):
            p.problems.append(
                "Username must be 3–64 characters: lowercase letters, digits, dot, dash or underscore, "
                "starting with a letter or digit."
            )
        elif p.username in taken:
            p.problems.append(f"Username “{p.username}” is already in use.")
        elif p.username in first_at:
            p.problems.append(f"Username “{p.username}” is also on {first_at[p.username]}.")
        else:
            first_at[p.username] = where
        if not p.display_name:
            p.problems.append("Full name is empty.")
        elif len(p.display_name) > 128:
            p.problems.append("Full name is longer than 128 characters.")
        if p.password is not None:
            p.problems.extend(f"Temporary password: {m}" for m in password_problems(p.password, p.username))
        if any(c not in known for c in p.company_ids):
            p.problems.append("One of the companies no longer exists. Choose the file again.")


def candidate_out(p: Candidate) -> dict[str, Any]:
    return {
        "row": p.row,
        "username": p.username,
        "display_name": p.display_name,
        "role": p.role.value if p.role else None,
        "company_ids": p.company_ids,
        "totp_required": p.totp_required,
        "password": p.password,
        "problems": p.problems,
    }
