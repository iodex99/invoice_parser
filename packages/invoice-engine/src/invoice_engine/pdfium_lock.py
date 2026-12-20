"""One lock for every use of pdfium in this process.

pdfium is not thread safe, not even for two different files. The server draws pages for reviewers and reads files on
worker threads at the same time; without the lock two calls at once can crash the whole process. Hold it from opening
a document to closing it, and close pages and bitmaps inside it (an object left to the garbage collector is freed on
whichever thread runs it, outside the lock).
"""

from __future__ import annotations

import threading

PDFIUM_LOCK = threading.RLock()
