import io
import json
from pathlib import Path
import subprocess
import sys
import unittest

from PIL import Image


class CropTest(unittest.TestCase):
    def test_crop_uses_display_coordinates_after_exif_rotation(self):
        source = Image.new("RGB", (80, 40), "red")
        source.paste("blue", (40, 0, 80, 40))
        metadata = Image.Exif()
        metadata[274] = 3
        encoded = io.BytesIO()
        source.save(encoded, "JPEG", exif=metadata)
        args = json.dumps([[0, 0, 0.5, 1], False, 1, 100, "PNG"])
        result = subprocess.run(
            [sys.executable, str(Path(__file__).with_name("job_crop.py")), args],
            input=encoded.getvalue(), capture_output=True, check=True,
        )
        box, png = result.stdout.split(b"\n", 1)
        self.assertEqual(json.loads(box), [0, 0, 0.5, 1])
        red, _, blue = Image.open(io.BytesIO(png)).getpixel((20, 20))
        self.assertGreater(blue, red)


if __name__ == "__main__":
    unittest.main()
