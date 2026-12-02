"""Rewrite an nginx site file for the AWS->GCP switch.

Only server blocks that serve *.pharmabag.in on port 443 are touched:
  - an include of /etc/nginx/snippets/pb-switch.conf is added (maintenance
    switch: the snippet is either empty or "return 503")
  - in mode "forward", proxy_pass to a local app is pointed at the GCP server
    over HTTPS, keeping the original Host header.
Usage: python3 nginx_switch.py <include|forward> <file> [gcp-ip]
"""
import re, sys

mode, path = sys.argv[1], sys.argv[2]
gcp = sys.argv[3] if len(sys.argv) > 3 else ''
INCLUDE = 'include /etc/nginx/snippets/pb-switch.conf;'
lines = open(path).read().split('\n')

def blocks(lines):
    """Yield (start, end) line ranges of top-level 'server {' blocks."""
    depth, start = 0, None
    for i, raw in enumerate(lines):
        line = raw.split('#', 1)[0]
        if depth == 0 and re.match(r'\s*server\s*\{', line):
            start = i
        depth += line.count('{') - line.count('}')
        if start is not None and depth == 0:
            yield start, i
            start = None

out = list(lines)
offset = 0
for s, e in list(blocks(lines)):
    blk = lines[s:e + 1]
    text = '\n'.join(blk)
    if not re.search(r'server_name\s+[^;]*(?<![\w.-])(?:(?:www|seller|admin|api|blog)\.)?pharmabag\.in\b', text):
        continue
    if not re.search(r'listen\s+(\[::\]:)?443\b', text):
        continue
    new = []
    included = INCLUDE in text
    depth = 0
    loc = None  # (index in new, has_host)
    for raw in blk:
        code = raw.split('#', 1)[0]
        if mode == 'forward' and re.search(r'proxy_pass\s+http://127\.0\.0\.1:\d+\s*;', code):
            indent = re.match(r'\s*', raw).group(0)
            new.append(f'{indent}proxy_pass https://{gcp};')
            new.append(f'{indent}proxy_ssl_server_name on;')
            new.append(f'{indent}proxy_ssl_name $host;')
            if loc is not None and not loc[1]:
                new.append(f'{indent}proxy_set_header Host $host;')
                loc = (loc[0], True)
            continue
        if re.match(r'\s*location\b', code):
            # does this location (up to its closing brace) already set Host?
            j = blk.index(raw)
            d, has_host = 0, False
            for r2 in blk[j:]:
                c2 = r2.split('#', 1)[0]
                if re.search(r'proxy_set_header\s+Host\s', c2):
                    has_host = True
                d += c2.count('{') - c2.count('}')
                if d == 0 and '{' in ''.join(blk[j:blk.index(r2) + 1]):
                    break
            loc = (len(new), has_host)
        new.append(raw)
        if not included and re.match(r'\s*listen\s+443\b', code):
            indent = re.match(r'\s*', raw).group(0)
            new.append(f'{indent}{INCLUDE}')
            included = True
    out[s + offset:e + 1 + offset] = new
    offset += len(new) - len(blk)

open(path, 'w').write('\n'.join(out))
