"""Combine captured frames of the isolated Windows overlay on a neutral background."""

import argparse
import json
import os
from pathlib import Path
import subprocess

from PIL import Image, ImageDraw, ImageFont


def main(directory: Path, ffmpeg: str) -> None:
    frames = json.loads((directory / "frames.json").read_text(encoding="utf-8"))
    if not frames:
        raise ValueError("The test did not capture any overlay frames.")
    fonts = Path(os.environ["WINDIR"]) / "Fonts"
    title = ImageFont.truetype(fonts / "segoeuib.ttf", 33)
    body = ImageFont.truetype(fonts / "segoeui.ttf", 25)
    small = ImageFont.truetype(fonts / "segoeui.ttf", 18)
    sequence = []
    for index, frame in enumerate(frames, 1):
        image = Image.new("RGBA", (1120, 670), "#1b2030")
        draw = ImageDraw.Draw(image)
        draw.text((34, 30), "Companion Lab 0.3.9 · Windows", font=title, fill="#ffffff")
        draw.text((36, 83), "Йоруичи на рабочем столе · отладочный запуск", font=small, fill="#c6d6e5")
        draw.rounded_rectangle((36, 133, 1084, 622), radius=18, fill="#2b3245")
        draw.line((588, 568, 1026, 568), fill="#8396b4", width=2)
        words = frame["label"].split()
        lines = [""]
        for word in words:
            row = f"{lines[-1]} {word}".strip()
            if draw.textlength(row, font=body) > 445 and lines[-1]:
                lines.append(word)
            else:
                lines[-1] = row
        draw.multiline_text((64, 223), "\n".join(lines), font=body, fill="#ffffff", spacing=9)
        pngs = frame.get("pngs") or [frame["png"]]
        for sample, name in enumerate(pngs, 1):
            card = image.copy()
            with Image.open(directory / name) as original:
                avatar = original.convert("RGBA")
            avatar.thumbnail((460, 420), Image.Resampling.LANCZOS)
            card.alpha_composite(avatar, (806 - avatar.width // 2, 568 - avatar.height))
            png = f"card-{index:02}-{sample:02}.png"
            card.convert("RGB").save(directory / png)
            duration = 2 if sample == len(pngs) else 0.13
            sequence.append(f"file '{png}'\nduration {duration}\n")
    sequence.append(f"file '{png}'\n")
    (directory / "sequence.txt").write_text("".join(sequence), encoding="utf-8")
    subprocess.run(
        [ffmpeg, "-y", "-loglevel", "error", "-f", "concat", "-safe", "1", "-i", "sequence.txt",
         "-vf", "fps=25", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-movflags", "+faststart", "windows-desktop-life.mp4"],
        cwd=directory,
        check=True,
    )


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path)
    parser.add_argument("--ffmpeg", default="ffmpeg")
    args = parser.parse_args()
    main(args.directory, args.ffmpeg)
