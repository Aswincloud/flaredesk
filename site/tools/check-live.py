#!/usr/bin/env python3
"""Check the deployed site: status, security headers, own assets and every link.

    python3 site/tools/check-live.py [base-url]
"""
import re
import sys
import urllib.error
import urllib.request
from pathlib import Path

BASE = (sys.argv[1] if len(sys.argv) > 1 else "https://flaredesk.aswincloud.com").rstrip("/")
PUB = Path(__file__).resolve().parents[1] / "public"
bad = 0


def fetch(url):
    req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0 (link check)"})
    try:
        with urllib.request.urlopen(req, timeout=20) as r:
            return r.status, r.headers
    except urllib.error.HTTPError as e:
        return e.code, e.headers
    except Exception as e:  # DNS, TLS, timeout
        return str(e), {}


status, headers = fetch(BASE + "/")
print(status, BASE + "/")
for h in ("content-security-policy", "strict-transport-security", "x-content-type-options",
          "x-frame-options", "referrer-policy", "permissions-policy"):
    v = headers.get(h)
    print(f"  {h}: {v}")
    bad += v is None

html = (PUB / "index.html").read_text()
local = sorted(set(re.findall(r'(?:href|src)="(/[^"#]+)', html)) | set(
    u.split()[0] for s in re.findall(r'srcset="([^"]+)"', html) for u in s.split(", "))
    | {"/robots.txt", "/sitemap.xml", "/og.png", "/icons.svg"})
for path in local:
    s, h = fetch(BASE + path)
    ok = s == 200
    bad += not ok
    print(s, path, h.get("content-type", ""), "" if ok else "<-- FAIL")
s, _ = fetch(BASE + "/no-such-page")
print(s, "/no-such-page (expect 404)")
bad += s != 404

for url in sorted(set(re.findall(r'href="(https://[^"]+)"', html))):
    if url.startswith(BASE):
        continue
    s, _ = fetch(url)
    ok = s == 200
    bad += not ok
    print(s, url, "" if ok else "<-- FAIL")

anchors = set(re.findall(r'href="#([^"]+)"', html))
ids = set(re.findall(r'id="([^"]+)"', html))
print("missing anchors:", sorted(anchors - ids) or "none")
bad += len(anchors - ids)
sys.exit(1 if bad else 0)
