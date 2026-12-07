import multiprocessing

from ocr_worker.main import run

if __name__ == "__main__":
    multiprocessing.freeze_support()
    run()
