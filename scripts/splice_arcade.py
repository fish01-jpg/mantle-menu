"""Replace the inline <script id="arcadeModule"> body with arcade.js, then mirror to sp1der.html.

The inline block is stored with LF endings; arcade.js is CRLF, so it is normalised on splice.
"""
import shutil

js = open('arcade.js', encoding='utf-8', newline='').read().replace('\r\n', '\n')
html = open('index.html', encoding='utf-8', newline='').read()
open_tag = '<script id="arcadeModule">\r\n'
start = html.index(open_tag) + len(open_tag)
end = html.index('\n</script>', start) + 1
html = html[:start] + js + html[end:]
open('index.html', 'w', encoding='utf-8', newline='').write(html)
shutil.copyfile('index.html', 'sp1der.html')
print('spliced', js.count('\n'), 'lines')
