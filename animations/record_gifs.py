#!/usr/bin/env python3
"""Record architecture-overview.html as one animated GIF per scenario.

    python3 record_gifs.py                  # every scenario
    python3 record_gifs.py tax savings      # only these scenario ids

Writes architecture-overview-<id>.gif next to this script. Needs Playwright with
Chromium and Pillow:

    pip install playwright pillow && playwright install chromium

The page runs on Playwright's virtual clock and its CSS animations are paused and
stepped by hand, so every frame is exactly 1/FPS apart, however slow the screenshots
are. The frames are written to a temporary folder, then encoded with one shared
palette (so colours don't shift from frame to frame); each GIF frame stores only the
part that changed.
"""

import argparse
import functools
import pathlib
import tempfile
import threading
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from typing import List

from PIL import Image
from playwright.sync_api import Page, sync_playwright

HERE = pathlib.Path(__file__).resolve().parent
PAGE = "architecture-overview.html"

# The token colours cover few pixels, so a median-cut palette would merge them into
# their neighbours. A band of each (chip fill + border, plus the diagram's accent
# colours) is added to the palette source so each keeps its own entry.
SWATCHES = [
    "#f2c14e", "#c9961c", "#4fd1e8", "#139bb8", "#b18cff", "#7d52e0", "#f472b6", "#d23b86",
    "#8be28b", "#3e9f4b", "#6b6457", "#b9cff0", "#5f8bd3", "#FF6A00", "#DA4026", "#2875E2",
    "#036897", "#b85450", "#FF6666", "#7EA6E0", "#d9a21f",
]


class QuietHandler(SimpleHTTPRequestHandler):
    def log_message(self, format: str, *args: object) -> None:
        pass


def serve() -> ThreadingHTTPServer:
    handler = functools.partial(QuietHandler, directory=str(HERE))
    server = ThreadingHTTPServer(("127.0.0.1", 0), handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server


def record(page: Page, base: str, scenario: str, out_dir: pathlib.Path, step_ms: int, max_frames: int) -> int:
    """Play one scenario to its end, one screenshot per step_ms of page time."""
    page.clock.install()
    page.goto(f"{base}/{PAGE}?scenario={scenario}&tour=0")
    count = 0
    while count < max_frames:
        page.evaluate(
            "(dt) => document.getAnimations().forEach((a) => { a.pause(); a.currentTime = (a.currentTime || 0) + dt; })",
            step_ms,
        )
        page.screenshot(path=str(out_dir / f"{count:05d}.png"))
        count += 1
        page.clock.run_for(step_ms)
        # The play button turns back to "Play" once the last step has finished.
        if page.evaluate("document.getElementById('play').textContent") == "Play":
            return count
    raise RuntimeError(f"{scenario}: no end after {max_frames} frames")


def encode(frames_dir: pathlib.Path, count: int, out: pathlib.Path, step_ms: int, hold_ms: int) -> None:
    paths = [frames_dir / f"{i:05d}.png" for i in range(count)]
    samples = [Image.open(paths[i]).convert("RGB") for i in range(0, count, max(1, count // 12))]
    w, h = samples[0].size
    band = h // 2
    sheet = Image.new("RGB", (w, h * len(samples) + band))
    for k, im in enumerate(samples):
        sheet.paste(im, (0, h * k))
    sw = w // len(SWATCHES) + 1
    for k, colour in enumerate(SWATCHES):
        sheet.paste(Image.new("RGB", (sw, band), colour), (k * sw, h * len(samples)))
    palette = sheet.quantize(colors=255, method=Image.Quantize.MEDIANCUT)

    frames = [Image.open(p).convert("RGB").quantize(palette=palette, dither=Image.Dither.NONE) for p in paths]
    durations = [step_ms] * count
    durations[-1] = hold_ms  # hold the final state before looping
    frames[0].save(out, save_all=True, append_images=frames[1:], duration=durations, loop=0, disposal=1)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("scenarios", nargs="*", help="scenario ids (default: all of them)")
    parser.add_argument("--size", default="1360x800", help="viewport, WIDTHxHEIGHT (default 1360x800)")
    parser.add_argument("--fps", type=int, default=10, help="frames per second (default 10)")
    parser.add_argument("--hold", type=float, default=2.5, help="seconds to hold the last frame (default 2.5)")
    parser.add_argument("--out", type=pathlib.Path, default=HERE, help="output folder (default: this folder)")
    args = parser.parse_args()
    width, height = (int(v) for v in args.size.lower().split("x"))
    step_ms = round(1000 / args.fps)

    server = serve()
    base = f"http://127.0.0.1:{server.server_address[1]}"
    try:
        with sync_playwright() as pw:
            browser = pw.chromium.launch()
            # Ask the page for its scenario ids, so they never drift from the script.
            probe = browser.new_page()
            probe.goto(f"{base}/{PAGE}?at=0")
            known: List[str] = probe.evaluate("window.SCENARIO_IDS")
            probe.close()
            wanted = args.scenarios or known
            unknown = [s for s in wanted if s not in known]
            if unknown:
                parser.error(f"unknown scenario(s) {', '.join(unknown)}; choose from {', '.join(known)}")

            for scenario in wanted:
                with tempfile.TemporaryDirectory() as tmp:
                    frames_dir = pathlib.Path(tmp)
                    context = browser.new_context(viewport={"width": width, "height": height})
                    count = record(context.new_page(), base, scenario, frames_dir, step_ms, max_frames=300 * args.fps)
                    context.close()
                    out = args.out / f"architecture-overview-{scenario}.gif"
                    encode(frames_dir, count, out, step_ms, round(args.hold * 1000))
                    print(f"{out.name}: {count / args.fps:.1f} s, {out.stat().st_size / 1e6:.2f} MB")
            browser.close()
    finally:
        server.shutdown()


if __name__ == "__main__":
    main()
