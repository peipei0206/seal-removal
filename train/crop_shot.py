import sys
from PIL import Image

src = r"D:\cutout-tools\seal-ai\out\ui_new.png"
box = tuple(int(v) for v in sys.argv[1:5])
scale = int(sys.argv[5]) if len(sys.argv) > 5 else 3
out = sys.argv[6] if len(sys.argv) > 6 else r"D:\cutout-tools\seal-ai\out\ui_crop.png"
im = Image.open(src).convert("RGB").crop(box)
im = im.resize((im.width * scale, im.height * scale), Image.LANCZOS)
im.save(out)
print(out, im.size)
