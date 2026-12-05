# Builds media/wet-tiles-demo.gif from capture-tiles.mjs frames: paper crop plus a caption band.
import json
from PIL import Image, ImageDraw, ImageFont
from pathlib import Path
root=Path(__file__).resolve().parents[1]
src=root/'media/frames/tiles'
paths=sorted(src.glob('[0-9]*.png'))
labels=json.loads((src/'labels.json').read_text())
assert len(labels)==len(paths)
def font(size,bold=False):
 for name in (['DejaVuSans-Bold.ttf'] if bold else ['DejaVuSans.ttf']):
  for d in ['/usr/share/fonts/truetype/dejavu','C:/Windows/Fonts']:
   try: return ImageFont.truetype(f'{d}/{name}',size)
   except OSError: pass
 return ImageFont.load_default(size)
TITLE,DETAIL=font(20,True),font(15)
BAND=78
def compose(path,label):
 with Image.open(path) as im:
  im=im.convert('RGB')
  # Crop to the paper (with a dark margin), located from the frame instead of hard-coded.
  gray=im.convert('L').point(lambda v:255 if v>128 else 0)
  x0,y0,x1,y1=gray.getbbox()
  m=14; paper=im.crop((x0-m,y0-m,x1+m,y1+m))
 out=Image.new('RGB',(paper.width,paper.height+BAND),(9,11,16))
 out.paste(paper,(0,BAND))
 d=ImageDraw.Draw(out)
 d.text((16,14),label['title'],font=TITLE,fill=(169,197,255))
 d.text((16,46),label['detail'],font=DETAIL,fill=(237,242,252))
 return out
frames=[compose(p,l) for p,l in zip(paths,labels)]
sheet=Image.new('RGB',(frames[0].width*4,frames[0].height))
for i,k in enumerate([0,30,60,len(frames)-30]): sheet.paste(frames[k],(i*frames[0].width,0))
palette=sheet.quantize(colors=256)
frames=[f.quantize(palette=palette,dither=Image.Dither.NONE) for f in frames]
# Hold the first frame, each caption change, and the end.
durations=[60]*len(frames)
for i in range(len(frames)):
 if i==0 or labels[i]['title']!=labels[i-1]['title']: durations[i]=1400
durations[-1]=2500
frames[0].save(root/'media/wet-tiles-demo.gif',save_all=True,append_images=frames[1:],duration=durations,loop=0,optimize=True)
print(len(frames),'frames; saved media/wet-tiles-demo.gif')
