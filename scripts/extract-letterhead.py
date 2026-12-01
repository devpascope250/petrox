"""Turns the Word form's header2 (default header) and footer1 into a drawing spec.

Rebuild assets/letterhead/ when the company's Word form changes:

  mkdir /tmp/form && unzip -o "FORMS- IMS -LOADING ORDER).docx" -d /tmp/form
  python3 -I scripts/extract-letterhead.py /tmp/form/word > assets/letterhead/letterhead.json
  cp /tmp/form/word/media/<the logo the header uses> assets/letterhead/logo.png
  # then set the header image's "file" to "logo.png" in the JSON

Positions are in points. x is measured from the left text margin (Word's
"margin"/"column" anchors both sit there on this form). Header y is measured
from the top of the page, footer y from the bottom of the page, so the spec
fits any page height. Calibrated against the form's own PDF print: the header
paragraph sits 35.4pt from the top, the footer paragraph 46.8pt from the bottom.
"""
import json, re, sys
from xml.etree import ElementTree as ET

NS = {
  "wp": "http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing",
  "a": "http://schemas.openxmlformats.org/drawingml/2006/main",
  "w": "http://schemas.openxmlformats.org/wordprocessingml/2006/main",
  "wps": "http://schemas.microsoft.com/office/word/2010/wordprocessingShape",
  "pic": "http://schemas.openxmlformats.org/drawingml/2006/picture",
  "r": "http://schemas.openxmlformats.org/officeDocument/2006/relationships",
}
EMU = 12700.0
HEADER_TOP, FOOTER_FROM_BOTTOM = 35.4, 46.8
SCHEME = {"bg1": "FFFFFF", "accent1": "EE2545"}

def color(node):
  if node is None: return None
  s = node.find(".//a:solidFill/a:srgbClr", NS)
  if s is not None: return "#" + s.get("val")
  s = node.find(".//a:solidFill/a:schemeClr", NS)
  if s is not None: return "#" + SCHEME.get(s.get("val"), "000000")
  return None

def svg_paths(geom, w, h, turn=False, flip_h=False, flip_v=False):
  """Each path scaled to the shape's box; a 180° turn maps (x, y) to (w-x, h-y)."""
  out = []
  for path in geom.findall(".//a:path", NS):
    pw = float(path.get("w") or 1) or 1; ph = float(path.get("h") or 1) or 1
    sx, sy = w / pw, h / ph
    d = []
    for cmd in path:
      tag = cmd.tag.split("}")[1]
      pts = [(float(p.get("x")) * sx, float(p.get("y")) * sy) for p in cmd.findall("a:pt", NS)]
      if turn: pts = [(w - x, h - y) for x, y in pts]
      if flip_h: pts = [(w - x, y) for x, y in pts]
      if flip_v: pts = [(x, h - y) for x, y in pts]
      fmt = lambda p: f"{p[0]:.2f} {p[1]:.2f}"
      if tag == "moveTo": d.append("M " + fmt(pts[0]))
      elif tag == "lnTo": d.append("L " + fmt(pts[0]))
      elif tag == "cubicBezTo": d.append("C " + " ".join(fmt(p) for p in pts))
      elif tag == "close": d.append("Z")
      else: raise SystemExit("unsupported path command " + tag)
    out.append(" ".join(d))
  return out

def anchors(xml_path, rels, origin):
  root = ET.parse(xml_path).getroot()
  items = []
  for anchor in root.iter("{%s}anchor" % NS["wp"]):
    x = int(anchor.find("wp:positionH/wp:posOffset", NS).text) / EMU
    yoff = int(anchor.find("wp:positionV/wp:posOffset", NS).text) / EMU
    ext = anchor.find("wp:extent", NS)
    w, h = int(ext.get("cx")) / EMU, int(ext.get("cy")) / EMU
    y = HEADER_TOP + yoff if origin == "top" else FOOTER_FROM_BOTTOM - yoff
    order = int(anchor.get("relativeHeight"))
    blip = anchor.find(".//a:blip", NS)
    if blip is not None:
      items.append({"z": order, "kind": "image", "x": x, "y": y, "w": w, "h": h,
                    "file": rels[blip.get("{%s}embed" % NS["r"])].split("/")[-1]})
      continue
    sp = anchor.find(".//wps:wsp", NS)
    if sp is None: continue
    sppr = sp.find("wps:spPr", NS)
    xfrm = sppr.find("a:xfrm", NS)
    rot = int(xfrm.get("rot") or 0) if xfrm is not None else 0
    if rot not in (0, 10800000): raise SystemExit("rotation other than 180° — not handled")
    turn = rot == 10800000
    flip_h = xfrm is not None and xfrm.get("flipH") == "1"
    flip_v = xfrm is not None and xfrm.get("flipV") == "1"
    texts = ["".join(t.text or "" for t in p.iter("{%s}t" % NS["w"])) for p in sp.iter("{%s}p" % NS["w"])]
    texts = [t.strip() for t in texts if t.strip()]
    if texts:
      items.append({"z": order, "kind": "text", "x": x, "y": y, "w": w, "h": h, "lines": texts})
      continue
    fill = color(sppr)
    cust = sppr.find("a:custGeom", NS)
    prst = sppr.find("a:prstGeom", NS)
    if cust is not None:
      items.append({"z": order, "kind": "shape", "x": x, "y": y, "w": w, "h": h, "fill": fill, "paths": svg_paths(cust, w, h, turn, flip_h, flip_v)})
    elif prst is not None and prst.get("prst") == "rect" and fill:
      items.append({"z": order, "kind": "shape", "x": x, "y": y, "w": w, "h": h, "fill": fill, "paths": [f"M 0 0 L {w:.2f} 0 L {w:.2f} {h:.2f} L 0 {h:.2f} Z"]})
  items.sort(key=lambda item: item["z"])
  for item in items: item.pop("z")
  return items

def rels_of(path):
  root = ET.parse(path).getroot()
  return {r.get("Id"): r.get("Target") for r in root}

word = sys.argv[1]
spec = {
  "source": "FORMS- IMS -LOADING ORDER).docx — header2 (default) and footer1",
  "contentWidth": 468.0,
  "header": anchors(f"{word}/header2.xml", rels_of(f"{word}/_rels/header2.xml.rels"), "top"),
  "footer": anchors(f"{word}/footer1.xml", rels_of(f"{word}/_rels/footer1.xml.rels"), "bottom"),
  "text": {"size": 7.5, "color": "#6D6E71"},
}
print(json.dumps(spec, indent=1))
