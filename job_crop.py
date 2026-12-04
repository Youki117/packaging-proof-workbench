"""Render a bounded region of a local packaging proof for OCR or visual review."""
import io
import json
import sys
import warnings

from PIL import Image, ImageOps


def main():
    box, rotation, zoom, limit, fmt = json.loads(sys.argv[1])
    warnings.simplefilter("error", Image.DecompressionBombWarning)
    # Pillow seeks while decoding; Windows stdin pipes do not support random access.
    with Image.open(io.BytesIO(sys.stdin.buffer.read())) as image:
        # Browser and OCR coordinates refer to the displayed orientation.
        ImageOps.exif_transpose(image, in_place=True)
        width, height = image.size
        x, y, w, h = box
        left = max(0, round(x * width))
        top = max(0, round(y * height))
        right = min(width, round((x + w) * width))
        bottom = min(height, round((y + h) * height))
        w, h = right - left, bottom - top
        if w < 12 or h < 12:
            return
        # Keep the PNG original untouched; composite transparent proofs onto paper.
        region = image.crop((left, top, right, bottom)).convert("RGBA")
        canvas = Image.new("RGB", region.size, "white")
        canvas.paste(region, mask=region.getchannel("A"))
        if rotation:
            canvas = canvas.transpose(Image.Transpose.ROTATE_180)
        scale = min(zoom, limit / max(w, h))
        canvas = canvas.resize((max(1, round(w * scale)), max(1, round(h * scale))), Image.Resampling.LANCZOS)
        output = io.BytesIO()
        canvas.save(output, format=fmt, quality=85)
        if fmt == "JPEG" and output.tell() > 445_000:
            output = io.BytesIO()
            canvas.save(output, format=fmt, quality=65)
        out = sys.stdout.buffer
        out.write((json.dumps([left / width, top / height, w / width, h / height]) + "\n").encode("ascii"))
        out.write(output.getvalue())


if __name__ == "__main__":
    main()
