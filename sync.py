#!/usr/bin/env python3
"""Inline the Boot AI and Fishes Arcade modules into sp1der.html and index.html."""
import io

MODULES = [
    ('bootai.js', 'bootAImodule', '<!-- Boot AI - site control panel + synced boot sequence (module) -->'),
    ('arcade.js', 'arcadeModule', '<!-- Fishes Arcade - sidebar tab, fishcoin duels and the wins leaderboard (module) -->'),
    ('servers.js', 'serversModule', '<!-- Server Control - move the whole site to another server when one fills up (module) -->'),
    ('repair.js', 'sp1der-repair', '<!-- Data repair and re-sync - restore profiles and live records to the account server (module) -->'),
]

for fname, sid, comment in MODULES:
    js = io.open(fname, encoding='utf-8').read().strip()
    assert '</script' not in js.lower()
    for f in ('sp1der.html', 'index.html'):
        s = io.open(f, 'rb').read().decode('utf-8')
        nl = '\r\n' if '\r\n' in s else '\n'
        marker = '<script id="%s">' % sid
        start = s.find(marker)
        if start == -1:
            end_marker = s.rfind('</body></html>')
            block = (comment + nl + marker + nl + js + nl + '</script>' + nl)
            s = s[:end_marker] + block + s[end_marker:]
        else:
            end = s.find('</script>', start)
            assert end != -1
            s = s[:start] + marker + nl + js + nl + '</script>' + s[end + len('</script>'):]
        io.open(f, 'wb').write(s.encode('utf-8'))
        print(f, '<-', fname, '->', len(s.encode('utf-8')), 'bytes')
