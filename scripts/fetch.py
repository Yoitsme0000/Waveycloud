#!/usr/bin/env python3
"""Download one file, getting past APKPure's bot check.

APKPure answers a plain curl with Cloudflare's "Just a moment" page (HTTP 403),
so earlier runs logged DOWNLOAD FAILED and installed nothing. cloudscraper
answers that check the way a browser does, so the same URL returns the APK.
If cloudscraper is not installed this falls back to a plain urllib download,
which is enough for hosts that do not use the check (Aptoide, F-Droid).

"fdroid:<package>" means the version F-Droid currently suggests for that package,
for apps that stop working when they fall behind (NewPipe).

Usage: python3 fetch.py <url> <output file>
"""
import json
import sys
import urllib.request


def fdroid_url(package):
    req = urllib.request.Request(
        "https://f-droid.org/api/v1/packages/" + package,
        headers={"User-Agent": "Mozilla/5.0"},
    )
    with urllib.request.urlopen(req, timeout=30) as r:
        code = int(json.load(r)["suggestedVersionCode"])
    return "https://f-droid.org/repo/%s_%d.apk" % (package, code)


def main():
    if len(sys.argv) != 3:
        print("usage: fetch.py <url> <output file>", file=sys.stderr)
        return 2
    url, out = sys.argv[1], sys.argv[2]
    if url.startswith("fdroid:"):
        url = fdroid_url(url[len("fdroid:"):])
    try:
        import cloudscraper

        with cloudscraper.create_scraper() as s:
            r = s.get(url, stream=True, timeout=120)
            r.raise_for_status()
            kind = (r.headers.get("content-type") or "").lower()
            if "html" in kind:
                print("got a web page, not a file: " + kind, file=sys.stderr)
                return 1
            with open(out, "wb") as f:
                for chunk in r.iter_content(1 << 20):
                    if chunk:
                        f.write(chunk)
    except ImportError:
        req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
        with urllib.request.urlopen(req, timeout=120) as r, open(out, "wb") as f:
            while True:
                chunk = r.read(1 << 20)
                if not chunk:
                    break
                f.write(chunk)
    return 0


if __name__ == "__main__":
    sys.exit(main())
