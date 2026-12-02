import sys
from PIL import Image

src = sys.argv[1]
box = tuple(int(v) for v in sys.argv[2:6])
scale = int(sys.argv[6]) if len(sys.argv) > 6 else 2
out = sys.argv[7]
im = Image.open(src).convert("RGB").crop(box)
im = im.resize((im.width * scale, im.height * scale), Image.LANCZOS)
im.save(out)
print(out, im.size)
