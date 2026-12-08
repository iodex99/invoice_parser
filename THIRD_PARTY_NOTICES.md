# Third-party notices

Generated 2026-12-07 by `scripts/generate_notices.py`. Invoice Parser includes the following third-party software. Each is used under the licence shown.

## Models, runtimes and tools

| Component | Licence | Source |
|---|---|---|
| PaddleOCR PP-OCRv3/v4 models (detection, recognition) | Apache-2.0 | https://github.com/PaddlePaddle/PaddleOCR |
| RapidOCR | Apache-2.0 | https://github.com/RapidAI/RapidOCR |
| PDFium (via pypdfium2) | BSD-3-Clause | https://pdfium.googlesource.com/pdfium/ |
| WinSW 2.12.0 (service wrapper) | MIT | https://github.com/winsw/winsw |
| NSIS (installer runtime) | zlib/libpng | https://nsis.sourceforge.io/License |
| Python 3.13 runtime | PSF-2.0 | https://docs.python.org/3/license.html |
| PyInstaller bootloader | GPL-2.0 with bootloader exception (permits distribution of bundled apps) | https://pyinstaller.org/en/stable/license.html |

## Python packages (server)

| Package | Version | Licence |
|---|---|---|
| alembic | 1.20.1 | MIT |
| annotated-doc | 0.0.7 | MIT |
| annotated-types | 0.8.0 | MIT |
| anyio | 4.16.0 | MIT |
| argon2-cffi | 25.1.0 | MIT |
| argon2-cffi-bindings | 26.2.0 | MIT |
| certifi | 2026.11.20 | Mozilla Public License 2.0 (MPL 2.0) |
| cffi | 2.1.1 | MIT-0 |
| charset-normalizer | 3.5.3 | MIT |
| click | 8.5.1 | BSD-3-Clause |
| colorama | 0.4.6 | BSD License |
| cryptography | 51.0.1 | Apache-2.0 OR BSD-3-Clause |
| et-xmlfile | 2.0.0 | MIT License |
| fastapi | 0.165.2 | MIT |
| flatbuffers | 25.12.19 | Apache Software License |
| h11 | 0.16.0 | MIT License |
| httpcore | 1.0.9 | BSD-3-Clause |
| httpx | 0.29.0 | BSD-3-Clause |
| idna | 3.21 | BSD-3-Clause |
| mako | 1.4.3 | MIT |
| markupsafe | 3.0.4 | BSD-3-Clause |
| numpy | 2.5.5 | BSD-3-Clause AND 0BSD AND MIT AND Zlib AND CC0-1.0 |
| onnxruntime | 1.32.0 | MIT License |
| opencv-python | 5.1.0.95 | Apache Software License |
| opencv-python-headless | 5.1.0.95 | Apache Software License |
| openpyxl | 3.1.5 | MIT License |
| opentelemetry-api | 1.46.1 | Apache-2.0 |
| packaging | 26.4 | Apache-2.0 OR BSD-2-Clause |
| pdfminer-six | 20260107 | MIT |
| pdfplumber | 0.11.11 | MIT License |
| pillow | 13.0.0 | MIT-CMU |
| protobuf | 7.36.2 | 3-Clause BSD License |
| psycopg | 3.3.9 | LGPL-3.0-only |
| psycopg-binary | 3.3.9 | LGPL-3.0-only |
| pyclipper | 1.4.0 | OSI Approved; MIT License |
| pycparser | 3.12 | BSD-3-Clause |
| pydantic | 2.14.4 | MIT |
| pydantic-core | 2.50.5 | MIT |
| pydantic-settings | 2.16.4 | MIT |
| pyotp | 2.12.4 | MIT |
| pypdfium2 | 5.15.2 | Apache-2.0 OR BSD-3-Clause (PDFium: BSD-3-Clause) |
| python-dotenv | 1.2.4 | BSD-3-Clause |
| python-multipart | 0.0.34 | Apache-2.0 |
| pyyaml | 6.0.4 | MIT License |
| rapidfuzz | 3.14.7 | MIT |
| rapidocr-onnxruntime | 1.4.4 | Apache-2.0 |
| shapely | 2.2.0 | BSD-3-Clause |
| six | 1.17.0 | MIT License |
| sqlalchemy | 2.1.10 | MIT |
| starlette | 1.10.0 | BSD-3-Clause |
| tqdm | 4.70.1 | MPL-2.0 AND MIT |
| typing-extensions | 4.16.0 | PSF-2.0 |
| typing-inspection | 0.4.5 | MIT |
| tzdata | 2026.6 | Apache-2.0 |
| uvicorn | 0.55.0 | BSD-3-Clause |

psycopg and psycopg-binary are licensed under LGPL-3.0. They are shipped unmodified as separate files in the server folder and can be replaced by the user; their source is available at https://github.com/psycopg/psycopg.

## Desktop app (npm, production dependencies)

| Package | Licence | Homepage |
|---|---|---|
| react 19.3.1 | MIT | https://react.dev/ |
| react-dom 19.3.1 | MIT | https://react.dev/ |
| scheduler 0.28.0 | MIT | https://react.dev/ |

## Phone capture page (npm, bundled into `capture.js`, served by the local API)

| Package | Licence | Homepage |
|---|---|---|
| @noble/ciphers 2.4.0 | MIT | https://github.com/paulmillr/noble-ciphers |

Its licence notice is kept at the end of `capture.js`.
