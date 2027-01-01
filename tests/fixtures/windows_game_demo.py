"""Render the isolated 0.3.8 test window, optional caption, and recorded checks."""

import argparse
import json
import os
from pathlib import Path
import subprocess

from PIL import Image, ImageDraw, ImageFont


def compose(directory: Path, ffmpeg: str) -> None:
    frames = json.loads((directory / "frames.json").read_text(encoding="utf-8"))
    if not frames:
        raise ValueError("No game session screenshots were recorded.")

    fonts = Path(os.environ["WINDIR"]) / "Fonts"
    title = ImageFont.truetype(fonts / "segoeuib.ttf", 28)
    body = ImageFont.truetype(fonts / "segoeui.ttf", 21)
    details = ImageFont.truetype(fonts / "segoeui.ttf", 17)
    sequence = []
    for index, frame in enumerate(frames, 1):
        image = Image.new("RGBA", (1120, 670), "#1c2030")
        draw = ImageDraw.Draw(image)
        draw.text((34, 24), "Companion Lab 0.3.8 · Windows", font=title, fill="#ffffff")
        draw.text((35, 67), "Синтетическое окно матча · локальный захват", font=details, fill="#b9c9df")
        source = Image.open(directory / frame["image"]).convert("RGBA")
        source.thumbnail((720, 535), Image.Resampling.LANCZOS)
        image.alpha_composite(source, (32, 113))
        draw.rounded_rectangle((764, 113, 1090, 640), radius=16, fill="#272f43")
        draw.multiline_text((786, 146), wrap(draw, frame["label"], body, 284), font=body, fill="#ffffff", spacing=7)
        draw.multiline_text((786, 230), wrap(draw, frame["detail"], details, 284), font=details, fill="#cbdceb", spacing=8)
        if "reply" in frame:
            caption = Image.open(directory / frame["reply"]).convert("RGBA")
            caption.thumbnail((278, 118), Image.Resampling.LANCZOS)
            image.alpha_composite(caption, (786, 330))
        name = f"card-{index:02}.png"
        image.convert("RGB").save(directory / name)
        sequence.append(f"file '{name}'\nduration 5\n")
    sequence.append(f"file '{name}'\n")
    (directory / "sequence.txt").write_text("".join(sequence), encoding="utf-8")
    subprocess.run(
        [ffmpeg, "-y", "-loglevel", "error", "-f", "concat", "-safe", "1", "-i", "sequence.txt",
         "-vf", "fps=25", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-movflags", "+faststart", "windows-game-session.mp4"],
        cwd=directory,
        check=True,
    )


def wrap(draw, text, font, width):
    lines = [""]
    for word in text.split():
        line = f"{lines[-1]} {word}".strip()
        if draw.textlength(line, font=font) > width and lines[-1]:
            lines.append(word)
        else:
            lines[-1] = line
    return "\n".join(lines)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path)
    parser.add_argument("--ffmpeg", default="ffmpeg")
    args = parser.parse_args()
    compose(args.directory, args.ffmpeg)
