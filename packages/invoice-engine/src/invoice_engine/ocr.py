"""Offline OCR engines.

Primary: RapidOCR (PP-OCRv4 detection, PP-OCRv5 English recognition; ONNX models, Apache-2.0) on ONNX Runtime CPU.
Fallback: Tesseract via its local executable, used only when installed and configured.

No engine downloads models or contacts any service at runtime. Models ship inside the installer.
"""

from __future__ import annotations

import logging
import os
import shutil
import statistics
import subprocess
import sys
import tempfile
import threading
from dataclasses import dataclass
from pathlib import Path
from typing import Any, ClassVar, Protocol

import numpy as np

from .imaging import rotate_quadrant
from .text import Word

log = logging.getLogger(__name__)


@dataclass
class OcrResult:
    words: list[Word]
    mean_conf: float
    engine: str
    rotation: int = 0

    @property
    def score(self) -> float:
        return sum(w.conf * len(w.text) for w in self.words)


class OcrEngine(Protocol):
    name: str

    def recognize(self, gray: np.ndarray) -> list[Word]: ...


# The PP-OCRv5 recogniser also knows symbols that print like ordinary characters: Greek capitals, one-character Roman
# numerals, several dashes. An invoice number holding one would look right on screen and match nothing, so each is
# read as the plain character it looks like. Symbols with a meaning of their own (m², ½, ₹) are kept.
_LOOKALIKES = str.maketrans(
    {
        **dict(zip("ΑΒΕΖΗΙΚΜΝΟΡΤΥΧοÅ", "ABEZHIKMNOPTYXoÅ", strict=True)),
        **{
            chr(0x2160 + i): s
            for i, s in enumerate(["I", "II", "III", "IV", "V", "VI", "VII", "VIII", "IX", "X", "XI", "XII"])
        },
        **{
            chr(0x2170 + i): s
            for i, s in enumerate(["i", "ii", "iii", "iv", "v", "vi", "vii", "viii", "ix", "x", "xi", "xii"])
        },
        **dict.fromkeys("‐‑‒–—―−", "-"),
        **dict.fromkeys("‘’‛′‵", "'"),
        **dict.fromkeys("“”„‟″", '"'),
        **{"№": "No", "∕": "/", "∗": "*", "∶": ":", "‚": ","},
    }
)


def plain_characters(text: str) -> str:
    return text.translate(_LOOKALIKES)


def _split_chars_into_words(
    chars: list[str],
    boxes: list[list[list[float]]],
    confs: list[float],
    w: int,
    h: int,
    *,
    gap_factor: float = 0.62,
    dx: float = 0.0,
    dy: float = 0.0,
) -> list[Word]:
    """Rebuild words from per-character boxes.

    Explicit space characters always split. A gap between neighbouring character boxes wider than
    ``gap_factor`` x the median character width also splits: the Chinese/English model drops spaces, and its
    CTC character boxes touch within a word while a space leaves a clear gap. Coordinates are shifted by
    (dx, dy) pixels before normalising (used for re-recognised crops).
    """
    if not chars:
        return []
    rects = []
    for b in boxes:
        xs = [p[0] + dx for p in b]
        ys = [p[1] + dy for p in b]
        rects.append((min(xs), min(ys), max(xs), max(ys)))
    widths = [r[2] - r[0] for ch, r in zip(chars, rects, strict=False) if not ch.isspace()]
    char_w = statistics.median(widths) if widths else 10.0
    gap_threshold = max(char_w * gap_factor, 2.0)
    words: list[Word] = []
    cur_chars: list[str] = []
    cur_rects: list[tuple[float, float, float, float]] = []
    cur_conf: list[float] = []

    def flush() -> None:
        if not cur_chars:
            return
        x0 = min(r[0] for r in cur_rects)
        y0 = min(r[1] for r in cur_rects)
        x1 = max(r[2] for r in cur_rects)
        y1 = max(r[3] for r in cur_rects)
        words.append(Word(plain_characters("".join(cur_chars)), x0 / w, y0 / h, x1 / w, y1 / h, min(cur_conf), "ocr"))
        cur_chars.clear()
        cur_rects.clear()
        cur_conf.clear()

    prev: tuple[float, float, float, float] | None = None
    for ch, r, c in zip(chars, rects, confs, strict=False):
        if ch.isspace():
            flush()
            prev = None
            continue
        if prev is not None and (r[0] - prev[2]) > gap_threshold:
            flush()
        cur_chars.append(ch)
        cur_rects.append(r)
        cur_conf.append(float(c))
        prev = r
    flush()
    return words


def models_dir() -> Path:
    """Where bundled OCR models live: IP_MODELS_DIR, the frozen app bundle, or the repository checkout."""
    env = os.environ.get("IP_MODELS_DIR")
    if env:
        return Path(env)
    frozen = getattr(sys, "_MEIPASS", None)
    if frozen:
        return Path(frozen) / "models" / "ocr"
    for parent in Path(__file__).resolve().parents:
        cand = parent / "models" / "ocr"
        if (cand / "manifest.json").exists():
            return cand
    return Path("models") / "ocr"


EN_REC_MODEL = "en_PP-OCRv5_rec_mobile.onnx"
# Lines the primary model reads with lower confidence than this are re-read by the fallback model.
FALLBACK_BELOW = 0.80
# Lines below this confidence after both attempts are discarded as noise (RapidOCR's own default is 0.5).
DROP_BELOW = 0.50


class RapidOcrEngine:
    """RapidOCR with two recognisers.

    Primary: PP-OCRv5 English recognition, which emits real word spaces. Lines it reads with low confidence
    are re-read with the bundled PP-OCRv4 Chinese/English recogniser (spaces rebuilt from character gaps). The higher-confidence reading wins.
    If the English model file is absent, the bundled recogniser is used alone.
    """

    _lock = threading.Lock()
    _instances: ClassVar[dict[str, object]] = {}
    _warned_missing = False

    def __init__(self, threads: int | None = None, en_model: Path | None = None) -> None:
        self.threads = threads or int(os.environ.get("IP_OCR_THREADS", "0")) or max(1, (os.cpu_count() or 2) // 2)
        self.en_model = en_model or (models_dir() / EN_REC_MODEL)
        self.has_en = self.en_model.exists()
        if not self.has_en and not RapidOcrEngine._warned_missing:
            RapidOcrEngine._warned_missing = True
            log.warning("English OCR model not found at %s; using the bundled recogniser only", self.en_model)
        self.name = "rapidocr-en+ch" if self.has_en else "rapidocr-ch"

    def _get(self, key: str) -> Any:
        with RapidOcrEngine._lock:
            inst = RapidOcrEngine._instances.get(key)
            if inst is None:
                from rapidocr_onnxruntime import RapidOCR

                kwargs: dict[str, Any] = {
                    "intra_op_num_threads": self.threads,
                    "inter_op_num_threads": 1,
                    "print_verbose": False,
                }
                if key == "en":
                    kwargs["rec_model_path"] = str(self.en_model)
                inst = RapidOCR(**kwargs)
                RapidOcrEngine._instances[key] = inst
            return inst

    @staticmethod
    def _item_words(item: Any, w: int, h: int, gap_factor: float, dx: float = 0.0, dy: float = 0.0) -> list[Word]:
        box, text, score = item[0], item[1], float(item[2])
        if len(item) >= 6 and item[3] and len(item[4]) == len(item[3]):
            return _split_chars_into_words(
                list(item[4]), item[3], list(item[5]), w, h, gap_factor=gap_factor, dx=dx, dy=dy
            )
        xs = [p[0] + dx for p in box]
        ys = [p[1] + dy for p in box]
        parts = plain_characters(str(text)).split()
        x0, x1 = min(xs), max(xs)
        total = sum(len(p) for p in parts) or 1
        cursor = x0
        out = []
        for p in parts:
            pw = (x1 - x0) * len(p) / total
            out.append(Word(p, cursor / w, min(ys) / h, (cursor + pw) / w, max(ys) / h, score, "ocr"))
            cursor += pw
        return out

    def _reread(self, rgb: np.ndarray, box: Any) -> tuple[float, list[Any], float, float]:
        """Re-read one detected line with the fallback recogniser. Returns (score, items, dx, dy)."""
        xs = [p[0] for p in box]
        ys = [p[1] for p in box]
        bh = max(ys) - min(ys)
        pad = max(4, int(bh * 0.6))
        x0, y0 = max(0, int(min(xs)) - pad), max(0, int(min(ys)) - pad)
        x1, y1 = min(rgb.shape[1], int(max(xs)) + pad), min(rgb.shape[0], int(max(ys)) + pad)
        crop = rgb[y0:y1, x0:x1]
        if crop.size == 0:
            return 0.0, [], 0.0, 0.0
        res, _ = self._get("ch")(crop, return_word_box=True, text_score=0.0, use_cls=False)
        items = list(res or [])
        if not items:
            return 0.0, [], 0.0, 0.0
        n = sum(len(str(i[1])) for i in items) or 1
        score = sum(float(i[2]) * len(str(i[1])) for i in items) / n
        return score, items, float(x0), float(y0)

    def recognize(self, gray: np.ndarray) -> list[Word]:
        return self.recognize_ex(gray, reread=True)[0]

    def recognize_ex(self, gray: np.ndarray, *, reread: bool | None = True) -> tuple[list[Word], bool]:
        """Read a page. Returns (words, rereads_skipped).

        ``reread=None`` decides per page: when most lines read poorly the page is probably turned, and re-reading
        every line with the fallback recogniser would only slow down the orientation search, so it is skipped."""
        h, w = gray.shape[:2]
        rgb = np.stack([gray] * 3, axis=-1) if gray.ndim == 2 else gray
        if not self.has_en:
            result, _ = self._get("ch")(rgb, return_word_box=True, use_cls=False)
            return [wd for item in result or [] for wd in self._item_words(item, w, h, 0.62)], False
        # use_cls=False: RapidOCR's line classifier would turn each line of an upside-down page the right way
        # round, so the page reads confidently while its layout stays inverted (title at the bottom, every table
        # row right to left). Without it such a page reads poorly and run_ocr turns the whole page instead.
        result, _ = self._get("en")(rgb, return_word_box=True, text_score=0.0, use_cls=False)
        items = list(result or [])
        if reread is None:
            low = sum(1 for item in items if float(item[2]) < FALLBACK_BELOW)
            reread = not (len(items) >= 10 and low > 0.5 * len(items))
        words: list[Word] = []
        for item in items:
            score = float(item[2])
            if reread and score < FALLBACK_BELOW:
                alt_score, alt_items, dx, dy = self._reread(rgb, item[0])
                if alt_items and alt_score > score:
                    if alt_score >= DROP_BELOW:
                        for alt in alt_items:
                            words.extend(self._item_words(alt, w, h, 0.62, dx, dy))
                    continue
            if score < DROP_BELOW:
                continue
            # explicit spaces from the English model; only split on clearly separate cells within one box
            words.extend(self._item_words(item, w, h, 1.5))
        return words, not reread


class TesseractEngine:
    name = "tesseract"

    def __init__(self, exe: str | None = None, lang: str = "eng") -> None:
        self.exe = exe or os.environ.get("IP_TESSERACT_EXE") or shutil.which("tesseract")
        self.lang = lang

    @property
    def available(self) -> bool:
        return bool(self.exe and Path(self.exe).exists())

    def recognize(self, gray: np.ndarray) -> list[Word]:
        if not self.available:
            raise RuntimeError("Tesseract is not installed")
        import cv2

        h, w = gray.shape[:2]
        with tempfile.TemporaryDirectory(prefix="ip-tess-") as td:
            img_path = Path(td) / "page.png"
            cv2.imwrite(str(img_path), gray)
            # argument list, no shell; input path is our own temp file
            proc = subprocess.run(
                [str(self.exe), str(img_path), "stdout", "-l", self.lang, "--psm", "3", "tsv"],
                capture_output=True,
                text=True,
                timeout=300,
                check=False,
            )
        words: list[Word] = []
        for line in proc.stdout.splitlines()[1:]:
            cols = line.split("\t")
            if len(cols) < 12 or not cols[11].strip():
                continue
            conf = float(cols[10])
            if conf < 0:
                continue
            x, y, bw, bh = (int(c) for c in cols[6:10])
            words.append(Word(cols[11], x / w, y / h, (x + bw) / w, (y + bh) / h, conf / 100, "ocr"))
        return words


def default_engine() -> OcrEngine:
    choice = os.environ.get("IP_OCR_ENGINE", "rapidocr")
    if choice == "tesseract":
        t = TesseractEngine()
        if t.available:
            return t
        log.warning("Tesseract requested but not available; using RapidOCR")
    return RapidOcrEngine()


def _sideways_share(words: list[Word], width: int, height: int) -> float:
    """Share of multi-character words whose box is clearly taller than wide: text running up or down the page.
    The detector finds such lines and the recogniser reads them confidently, so confidence alone cannot tell a
    page scanned sideways from an upright one, but every word box comes out vertical."""
    multi = [w for w in words if len(w.text.strip()) >= 4]
    if len(multi) < 5:
        return 0.0
    tall = sum(1 for w in multi if (w.y1 - w.y0) * height > 1.5 * (w.x1 - w.x0) * width)
    return tall / len(multi)


def _recognize(engine: OcrEngine, gray: np.ndarray, *, probe: bool) -> tuple[list[Word], bool]:
    """``probe``: the reading may skip slow per-line re-reads when the page looks turned (see recognize_ex)."""
    ex = getattr(engine, "recognize_ex", None)
    if ex is not None:
        return ex(gray, reread=None if probe else True)  # type: ignore[no-any-return]
    return engine.recognize(gray), False


def run_ocr(gray: np.ndarray, engine: OcrEngine | None = None, *, detect_orientation: bool = True) -> OcrResult:
    engine = engine or default_engine()
    words, skipped = _recognize(engine, gray, probe=detect_orientation)
    res = OcrResult(words, _mean(words), engine.name, 0)
    if not detect_orientation:
        return res
    h, w = gray.shape[:2]
    if _sideways_share(words, w, h) >= 0.6:
        # The page lies on its side: read it upright both ways and keep the better reading.
        best: OcrResult | None = None
        for deg in (90, 270):
            rot = rotate_quadrant(gray, deg)
            cand_words, _ = _recognize(engine, rot, probe=True)
            cand = OcrResult(cand_words, _mean(cand_words), engine.name, deg)
            rh, rw = rot.shape[:2]
            if _sideways_share(cand_words, rw, rh) < 0.4 and (best is None or cand.score > best.score):
                best = cand
        if best is not None:
            return best  # the caller turns the page upright and reads it again in full
        return _full(engine, gray, res) if skipped else res
    if res.mean_conf >= 0.80 and len(words) >= 15:
        return res
    if len(words) >= 15 and _reads_as_invoice(words):
        # A blurred or faint page can read with low confidence and still be the right way up: words like
        # "Invoice", "GSTIN" and "Total" do not come out of a page that lies upside down or on its side.
        return _full(engine, gray, res) if skipped else res
    # Otherwise retry other quadrants only when the page reads poorly (upside-down scans, odd photos).
    best = res
    for deg in (180, 90, 270):  # upside down is the usual case
        rot = rotate_quadrant(gray, deg)
        cand_words, _ = _recognize(engine, rot, probe=True)
        rh, rw = rot.shape[:2]
        if _sideways_share(cand_words, rw, rh) >= 0.4:
            continue  # turned the wrong way: its text now runs up or down the page
        cand = OcrResult(cand_words, _mean(cand_words), engine.name, deg)
        if cand.score > best.score * 1.25:
            best = cand
            if cand.mean_conf >= 0.80 and len(cand_words) >= 15:
                break
    if best is res and skipped:
        return _full(engine, gray, res)  # upright after all, just hard to read
    return best


_INVOICE_WORDS = frozenset(
    [
        "invoice",
        "gstin",
        "gst",
        "total",
        "taxable",
        "amount",
        "qty",
        "quantity",
        "rate",
        "hsn",
        "hsn/sac",
        "cgst",
        "sgst",
        "igst",
        "buyer",
        "seller",
        "bill",
        "date",
        "description",
        "value",
        "tax",
    ]
)


def _reads_as_invoice(words: list[Word]) -> bool:
    found = {w.text.lower().strip(".:;,()") for w in words} & _INVOICE_WORDS
    return len(found) >= 5


def _full(engine: OcrEngine, gray: np.ndarray, res: OcrResult) -> OcrResult:
    """The full reading, with per-line re-reads, of a page whose probe reading skipped them."""
    words, _ = _recognize(engine, gray, probe=False)
    return OcrResult(words, _mean(words), engine.name, res.rotation)


def _mean(words: list[Word]) -> float:
    if not words:
        return 0.0
    total = sum(len(w.text) for w in words) or 1
    return sum(w.conf * len(w.text) for w in words) / total
