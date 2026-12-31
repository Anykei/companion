"""Read-only inspection of decoded WebP/PNG transparency. No screenshot access."""
from __future__ import annotations

import argparse
import csv
import hashlib
import io
import re
import sys
import zipfile
from collections import Counter
from pathlib import Path
from PIL import Image

def sources(path: Path):
    if path.is_file() and zipfile.is_zipfile(path):
        with zipfile.ZipFile(path) as archive:
            for item in archive.infolist():
                key = item.filename.replace(chr(92), "/")
                if not re.search(r"(^|/)(actions/[^/]+/[^/]+\.webp|art/[^/]+\.png|sprites/[^/]+/idle_0\.png)$",key,re.I):
                    continue
                if item.file_size>32*1024**2:
                    raise ValueError(f"Oversized entry {key}")
                yield key,archive.read(item)
    elif path.is_dir():
        for item in sorted(path.rglob("*")):
            if item.suffix.lower() not in (".webp",".png") or not item.is_file() or item.is_symlink(): continue
            if item.stat().st_size>32*1024**2: raise ValueError(f"Oversized entry {item}")
            yield item.relative_to(path).as_posix(),item.read_bytes()
    else:
        raise ValueError("Pass Companion_Atelier.zip or the exact directory containing the overlay images")

def inspect(name, data):
    with Image.open(io.BytesIO(data)) as im:
        w,h=im.size
        count=im.n_frames
        if w*h>32_000_000 or count>1000: raise ValueError(f"Too large: {name}")
        duration=0
        loop=im.info.get('loop','')
        min_transparent=100.0
        max_corner=0
        edges=0
        issues=set()
        for k in range(count):
            im.seek(k)
            im.load()
            duration+=im.info.get("duration",0)
            if 'A' not in im.getbands() and 'transparency' not in im.info: issues.add('no_alpha')
            a=im.convert("RGBA").getchannel("A")
            max_corner=max(max_corner,*(a.getpixel((x,y)) for x in (0,w-1) for y in (0,h-1)))
            zero=a.histogram()[0]
            box=a.getbbox()
            if not zero: issues.add('no_transparent_pixels')
            if not box: issues.add('empty_frame')
            if box and (box[0]==0 or box[1]==0 or box[2]==w or box[3]==h): edges+=1
            min_transparent=min(min_transparent,100*zero/(w*h))
        if max_corner: issues.add('inspect_corners')
        return [name,w,h,count,duration,loop,max_corner,round(min_transparent,2),edges,
                ",".join(sorted(issues)) or "ok",hashlib.sha256(data).hexdigest()]

def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('source',type=Path)
    parser.add_argument('--csv',type=Path,required=True, help="New CSV path")
    args=parser.parse_args()
    rows=[inspect(n,d) for n,d in sources(args.source)]
    if not rows: raise SystemExit("No PNG / WebP images found")
    with args.csv.open('x',encoding='utf-8-sig',newline='') as target:
        out=csv.writer(target)
        out.writerow("file width height frames duration_ms loop max_corner_alpha min_transparent_pct frames_touching_edge result sha256".split())
        for row in rows:
            if row[0].startswith(('=','+','-','@')): row[0]="'"+row[0]
            out.writerow(row)
    print("files",len(rows),"decoded frames",sum(r[3] for r in rows),"results",dict(Counter(r[9] for r in rows)))
    print("The presence of alpha alone does not prove correct native compositing.")
    return int(any(r[9]!="ok" for r in rows))
if __name__=="__main__": sys.exit(main())
