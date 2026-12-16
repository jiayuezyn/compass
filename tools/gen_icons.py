#!/usr/bin/env python3
"""Generate Compass PWA PNG icons (192 and 512) using only the Python stdlib."""
import zlib, struct, math

def write_png(path, w, h, rgba_pixels):
    def chunk(typ, data):
        return struct.pack(">I", len(data)) + typ + data + struct.pack(">I", zlib.crc32(typ + data) & 0xffffffff)
    raw = bytearray()
    for y in range(h):
        raw.append(0)  # filter type 0
        raw.extend(rgba_pixels[y * w * 4:(y + 1) * w * 4])
    sig = b"\x89PNG\r\n\x1a\n"
    ihdr = struct.pack(">IIBBBBB", w, h, 8, 6, 0, 0, 0)
    with open(path, "wb") as f:
        f.write(sig)
        f.write(chunk(b"IHDR", ihdr))
        f.write(chunk(b"IDAT", zlib.compress(bytes(raw), 9)))
        f.write(chunk(b"IEND", b""))

def lerp(a, b, t): return a + (b - a) * t
def lerp_color(c1, c2, t): return tuple(int(lerp(c1[i], c2[i], t)) for i in range(3))

def gen(size, path):
    w = h = size
    px = bytearray(w * h * 4)
    cx, cy = w / 2, h / 2
    R = size * 0.5
    # background gradient (dark blue) with rounded corners
    bg1 = (0x0b, 0x1f, 0x3a)
    bg2 = (0x10, 0x2a, 0x4c)
    teal = (0x2e, 0xc4, 0xb6)
    orange = (0xff, 0x6b, 0x35)
    white = (0xff, 0xff, 0xff)
    corner_r = size * 0.1875  # rounded rect radius

    for y in range(h):
        for x in range(w):
            i = (y * w + x) * 4
            # rounded rect mask
            dx = max(corner_r - x, 0, x - (w - 1 - corner_r))
            dy = max(corner_r - y, 0, y - (h - 1 - corner_r))
            in_corner = (dx > 0 and dy > 0 and dx * dx + dy * dy > corner_r * corner_r)
            if in_corner:
                px[i:i+4] = bytes([0, 0, 0, 0])
                continue
            # diagonal gradient bg
            t = (x + y) / (w + h)
            col = lerp_color(bg1, bg2, t)
            # distance from center
            ddx, ddy = x - cx, y - cy
            dist = math.sqrt(ddx * ddx + ddy * ddy)
            ring1 = size * 0.293  # outer teal ring
            ring2 = size * 0.215  # inner faint ring
            # teal ring
            if abs(dist - ring1) < size * 0.006:
                col = teal
            elif abs(dist - ring2) < size * 0.003:
                col = (255, 255, 255)
            # needles: north (orange) up, south (white) down
            ang = math.atan2(ddy, ddx)  # 0 = +x (east)
            # normalize so 0 = up (north)
            an = (ang + math.pi / 2) % (2 * math.pi)
            # north needle spans a narrow wedge pointing up
            half = 0.16
            needle_len = size * 0.265
            needle_base = size * 0.05
            if dist < needle_len and dist > needle_base:
                # angular distance from "up" (0) and "down" (pi)
                dn = min(an, 2 * math.pi - an)
                ds = abs(an - math.pi)
                if dn < half and dn < ds:
                    col = orange
                elif ds < half:
                    col = (255, 255, 255)
            # center hub
            if dist < size * 0.022:
                col = bg1
            # N label area: small orange dot near top
            if size >= 192 and abs(x - cx) < size * 0.05 and abs(y - (cy - size * 0.30)) < size * 0.035:
                col = orange
            px[i:i+4] = bytes([col[0], col[1], col[2], 255])
    write_png(path, w, h, px)
    print(f"wrote {path} ({size}x{size})")

gen(512, "public/icons/icon-512.png")
gen(192, "public/icons/icon-192.png")
