"""Compose the isolated WebView frames over a synthetic desktop."""

import argparse
import json
import os
from pathlib import Path
import subprocess

from PIL import Image, ImageDraw, ImageFont


def compose(directory: Path, ffmpeg: str) -> None:
    frames = json.loads((directory / "frames.json").read_text(encoding="utf-8"))
    if not frames or "base" not in frames[0]["evidence"]:
        raise ValueError("The first captured frame must show the pinned support.")
    fonts = Path(os.environ["WINDIR"]) / "Fonts"
    title = ImageFont.truetype(fonts / "segoeuib.ttf", 32)
    body = ImageFont.truetype(fonts / "segoeui.ttf", 21)
    detail = ImageFont.truetype(fonts / "segoeui.ttf", 17)
    pin_x, pin_y = 838, 530
    zoom = 1.15
    anchor = None
    concat = []
    for index, frame in enumerate(frames, 1):
        image = Image.new("RGBA", (1120, 630), "#201d32")
        draw = ImageDraw.Draw(image)
        draw.text((40, 31), "Companion Lab      0.3.7", font=title, fill="#ffffff")
        draw.text((42, 84), "Синтетический рабочий стол · отладка Windows", font=detail, fill="#d2c8e5")
        draw.rounded_rectangle((40, 138, 1080, 571), radius=20, fill="#302940", outline="#625670", width=1)
        draw.rounded_rectangle((60, 170, 492, 432), radius=14, fill="#211e34")
        draw.text((80, 190), frame["label"], font=body, fill="#ffffff")
        draw.line((655, pin_y, 1019, pin_y), fill="#a88beb", width=2)
        draw.text((860, 545), "Закреплённая опора", font=detail, fill="#e1cfef")

        evidence = frame["evidence"]
        if "base" in evidence:
            anchor = evidence["base"]
            drift = f"{evidence['delta']:.2f}".replace(".", ",")
            draw.text((80, 244), f"Смещение опоры   {drift} лог. пикселя", font=detail, fill="#dfceff")
        elif "clicks" in evidence:
            text = f"Клики   {evidence['clicks']}      Прокрутка   {evidence['scrolls']}\nПотери фокуса   {evidence['focus_losses']}"
            draw.multiline_text((80, 244), text, font=detail, fill="#dfceff", spacing=12)
        elif "event" in evidence:
            draw.text((80, 244), f"Событие матча   {evidence['event'][:12]}", font=detail, fill="#dfceff")

        avatar = Image.open(directory / frame["avatar"]).convert("RGBA")
        canvas = frame["canvas"]
        scale = min(canvas["width"] / avatar.width, canvas["height"] / avatar.height)
        fit = scale * zoom
        image.alpha_composite(
            avatar.resize((round(avatar.width * fit), round(avatar.height * fit)), Image.Resampling.LANCZOS),
            (round(pin_x - anchor[0] * fit), round(pin_y - anchor[1] * fit)),
        )
        if "caption" in frame:
            caption = Image.open(directory / frame["caption"]).convert("RGBA")
            base_x = canvas["left"] + (canvas["width"] - avatar.width * scale) / 2 + anchor[0] * scale
            base_y = canvas["top"] + canvas["height"] - (avatar.height - anchor[1]) * scale
            box = frame["captionBox"]
            x = round(pin_x + (box["x"] - base_x) * zoom)
            y = round(pin_y + (box["y"] - base_y) * zoom)
            image.alpha_composite(
                caption.resize((round(box["width"] * zoom), round(box["height"] * zoom)), Image.Resampling.LANCZOS),
                (x, y),
            )
        png = f"demo-{index:02}.png"
        image.convert("RGB").save(directory / png)
        concat.append(f"file '{png}'\nduration {3 if index > 4 else 2}\n")
    concat.append(f"file '{png}'\n")
    (directory / "sequence.txt").write_text("".join(concat), encoding="utf-8")
    subprocess.run(
        [ffmpeg, "-y", "-loglevel", "error", "-f", "concat", "-safe", "1", "-i", "sequence.txt",
         "-vf", "fps=25", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-movflags", "+faststart", "windows-demo.mp4"],
        cwd=directory,
        check=True,
    )


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path)
    parser.add_argument("--ffmpeg", default="ffmpeg")
    args = parser.parse_args()
    compose(args.directory, args.ffmpeg)
