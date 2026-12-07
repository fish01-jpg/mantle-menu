#!/usr/bin/env python3
"""Replace the inlined Boot AI module inside sp1der.html and index.html with bootai.js."""
import io, re, sys

js = io.open('bootai.js', encoding='utf-8').read().strip()
assert '</script' not in js.lower()

for f in ('sp1der.html', 'index.html'):
    s = io.open(f, 'rb').read().decode('utf-8')
    nl = '\r\n' if '\r\n' in s else '\n'
    start = s.find('<script id="bootAImodule">')
    if start == -1:
        end_marker = s.rfind('</body></html>')
        block = ('<!-- Boot AI - site control panel + synced boot sequence (module) -->' + nl +
                 '<script id="bootAImodule">' + nl + js + nl + '</script>' + nl)
        s = s[:end_marker] + block + s[end_marker:]
    else:
        end = s.find('</script>', start)
        assert end != -1
        s = s[:start] + '<script id="bootAImodule">' + nl + js + nl + '</script>' + s[end + len('</script>'):]
    io.open(f, 'wb').write(s.encode('utf-8'))
    print(f, '->', len(s.encode('utf-8')), 'bytes')
