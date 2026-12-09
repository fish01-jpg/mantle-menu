#!/usr/bin/env python3
"""Inline store.html into index.html as a <template>, so the shop runs the real
store markup and CSS inside the page instead of loading a URL.

Usage: python3 scripts/inline_store.py
Writes index.html and copies it to sp1der.html.

The generated template lives between these markers in index.html:

    <!--SP1DER_STORE_START-->
    <!--SP1DER_STORE_END-->
"""
import re
import shutil
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
STORE = ROOT / 'store.html'
INDEX = ROOT / 'index.html'
MIRROR = ROOT / 'sp1der.html'

START = '<!--SP1DER_STORE_START-->'
END = '<!--SP1DER_STORE_END-->'


def css_from_store(html: str) -> str:
    m = re.search(r'<style>(.*?)</style>', html, re.S)
    if not m:
        raise SystemExit('store.html has no <style> block')
    css = m.group(1)
    # shadow root has no body / :root, so retarget those rules at the host
    css = css.replace(':root{', ':host{')
    css = re.sub(r'(?m)^body\{', ':host{display:block;', css)
    css = css.replace('body{background:', ':host{display:block;background:')
    # the modal already prints the online-orders note
    css += '\n.promo{display:none}\n.backbar{display:none}\n.sp1der-store-body{padding-bottom:8px}\n'
    return css.strip()


def body_from_store(html: str) -> str:
    m = re.search(r'<body[^>]*>(.*?)</body>', html, re.S)
    if not m:
        raise SystemExit('store.html has no <body>')
    body = m.group(1)
    body = re.sub(r'<script\b.*?</script>', '', body, flags=re.S)
    return body.strip()


def main() -> None:
    store_html = STORE.read_text(encoding='utf-8')
    css = css_from_store(store_html)
    body = body_from_store(store_html)

    tpl = (
        START + '\n'
        '<template id="sp1derStoreTpl">\n'
        '<style>\n' + css + '\n</style>\n'
        '<div class="sp1der-store-body">\n' + body + '\n</div>\n'
        '</template>\n'
        + END
    )

    index = INDEX.read_text(encoding='utf-8')
    if START in index and END in index:
        a = index.index(START)
        b = index.index(END) + len(END)
        index = index[:a] + tpl + index[b:]
    else:
        marker = '</body>'
        at = index.rindex(marker)
        index = index[:at] + tpl + '\n' + index[at:]

    INDEX.write_text(index, encoding='utf-8')
    shutil.copyfile(INDEX, MIRROR)
    print('inlined store template: %d bytes of markup, %d bytes of CSS' % (len(body), len(css)))


if __name__ == '__main__':
    main()
