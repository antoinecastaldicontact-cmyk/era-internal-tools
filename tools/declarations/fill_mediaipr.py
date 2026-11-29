#!/usr/bin/env python3
"""Fill Media IPR's catalogue template (Labels Audio/Video .xlsm) with ERA's new releases.

Used by the 15th run (skill era-monthly-royalties, step 9). Edits the sheet XML inside the file, so
the template keeps its macros, its Validation tab and its dropdowns (openpyxl would drop the
validation extension). Text cells are written as inline strings.

Usage:
  python3 -I fill_mediaipr.py TEMPLATE.xlsm TRACKS.json OUT.xlsm

TRACKS.json: a list of objects, one per recording (one ISRC each):
  {"title": "Feel Better (Under The Sun)", "version": "Extended Mix", "isrc": "FXR832600123",
   "artists": ["Yofunders", "NUBE"], "release_date": "2026-07-24", "format": "Single",
   "duration": "00:03:41", "genre": "Dance", "composers": ["Enzo Femenia", "Gaëtan Barka"],
   "rights_pct": 100,
   "performers": [{"name": "Enzo Femenia", "category": "Contracted Artist", "role": "Instruments"}]}

Constants below come from ERA's accepted 2025 submission (MIPR-L39, ERA MUSIC, FR, World, Digital).
"""
import json
import re
import sys
import zipfile
from lxml import etree

NS = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main'
RNS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
PNS = 'http://schemas.openxmlformats.org/package/2006/relationships'
q = lambda tag: f'{{{NS}}}{tag}'

MEMBERSHIP = 'MIPR-L39'
CLAIMANT = 'ERA MUSIC'
P_LINE = 'ERA Music'
LABEL = 'ERA MUSIC'
COUNTRY = 'FR'
TERRITORIES = 'World'
MEDIA = 'Digital'
FORMATS = {'Single', 'EP', 'Album', 'Compilation'}
CATEGORIES = {'Contracted Artist', 'Other Featuring Artist', 'Non-Featuring Artist'}
FIRST_ROW = 3   # row 1 = column groups, row 2 = headers


def col_letter(n):
    s = ''
    while n:
        n, r = divmod(n - 1, 26)
        s = chr(65 + r) + s
    return s


def dmy(iso):
    m = re.match(r'^(\d{4})-(\d{2})-(\d{2})', str(iso or ''))
    return f'{m[3]}/{m[2]}/{m[1]}' if m else ''


def year(iso):
    m = re.match(r'^(\d{4})', str(iso or ''))
    return int(m[1]) if m else ''


def track_row(t):
    fmt = t.get('format') or 'Single'
    if fmt not in FORMATS:
        raise ValueError(f"{t.get('isrc')}: format « {fmt} » not in the Values tab")
    artists = ';'.join(a.strip() for a in t.get('artists', []) if a.strip())
    line_up = ';'.join(p['name'].strip() for p in t.get('performers', []) if p.get('name', '').strip())
    y = year(t.get('release_date'))
    return [
        MEMBERSHIP, CLAIMANT, t['title'], '', '', t['isrc'], artists, fmt, MEDIA, y, P_LINE,
        dmy(t.get('release_date')), LABEL, COUNTRY, TERRITORIES, 1, 1, t['title'], t.get('version', ''), '',
        t['isrc'], artists, line_up, t.get('duration', ''), t.get('genre') or 'Dance', t.get('rights_pct', 100),
        COUNTRY, y, dmy(t.get('release_date')), '', y, ';'.join(c.strip() for c in t.get('composers', []) if c.strip()),
    ]


def performer_rows(t):
    out = []
    for p in t.get('performers', []):
        cat = p.get('category') or 'Contracted Artist'
        if cat not in CATEGORIES:
            raise ValueError(f"{t['isrc']}: performer category « {cat} » not in the Values tab")
        out.append([t['isrc'], p['name'], cat, p.get('role') or 'Instruments'])
    return out


def sheet_paths(z):
    wb = etree.fromstring(z.read('xl/workbook.xml'))
    rels = etree.fromstring(z.read('xl/_rels/workbook.xml.rels'))
    target = {r.get('Id'): r.get('Target') for r in rels.findall(f'{{{PNS}}}Relationship')}
    out = {}
    for s in wb.find(q('sheets')):
        t = target[s.get(f'{{{RNS}}}id')]
        out[s.get('name')] = 'xl/' + t.lstrip('/').removeprefix('xl/')
    return out


def write_rows(xml, rows, first_row):
    root = etree.fromstring(xml)
    data = root.find(q('sheetData'))
    existing = {int(r.get('r')): r for r in data.findall(q('row'))}
    for i, values in enumerate(rows):
        rn = first_row + i
        row = existing.get(rn)
        if row is None:
            row = etree.Element(q('row'), r=str(rn))
            later = [r for n, r in sorted(existing.items()) if n > rn]
            if later:
                later[0].addprevious(row)
            else:
                data.append(row)
            existing[rn] = row
        cells = {c.get('r'): c for c in row.findall(q('c'))}
        for ci, v in enumerate(values, start=1):
            ref = f'{col_letter(ci)}{rn}'
            old = cells.get(ref)
            c = etree.Element(q('c'), r=ref)
            if old is not None and old.get('s'):
                c.set('s', old.get('s'))
            if v == '' or v is None:
                if old is None:
                    continue
            elif isinstance(v, (int, float)) and not isinstance(v, bool):
                etree.SubElement(c, q('v')).text = str(v)
            else:
                c.set('t', 'inlineStr')
                is_ = etree.SubElement(c, q('is'))
                tt = etree.SubElement(is_, q('t'))
                tt.text = str(v)
                tt.set('{http://www.w3.org/XML/1998/namespace}space', 'preserve')
            if old is not None:
                old.addprevious(c)
                row.remove(old)
            else:
                nxt = [x for x in row.findall(q('c')) if col_index(x.get('r')) > ci]
                (nxt[0].addprevious(c) if nxt else row.append(c))
        row.attrib.pop('spans', None)
    dim = root.find(q('dimension'))
    if dim is not None and rows:
        last = first_row + len(rows) - 1
        m = re.match(r'^([A-Z]+\d+):([A-Z]+)(\d+)$', dim.get('ref', ''))
        if m and int(m[3]) < last:
            dim.set('ref', f'{m[1]}:{m[2]}{last}')
    return etree.tostring(root, xml_declaration=True, encoding='UTF-8', standalone=True)


def col_index(ref):
    n = 0
    for ch in re.match(r'^([A-Z]+)', ref)[1]:
        n = n * 26 + ord(ch) - 64
    return n


def main(template, tracks_json, out):
    tracks = json.load(open(tracks_json, encoding='utf-8'))
    missing = [t.get('isrc') or t.get('title') for t in tracks if not (t.get('isrc') and t.get('title') and t.get('release_date'))]
    if missing:
        raise SystemExit(f'missing ISRC, title or release date: {missing}')
    with zipfile.ZipFile(template) as z:
        paths = sheet_paths(z)
        main_sheet, perf_sheet = paths['Audio_Video Template'], paths['Performers']
        new = {
            main_sheet: write_rows(z.read(main_sheet), [track_row(t) for t in tracks], FIRST_ROW),
            perf_sheet: write_rows(z.read(perf_sheet), [r for t in tracks for r in performer_rows(t)], 2),
        }
        with zipfile.ZipFile(out, 'w', zipfile.ZIP_DEFLATED) as zo:
            for item in z.infolist():
                data = new.get(item.filename, z.read(item.filename))
                zo.writestr(item, data)
    print(f'{len(tracks)} recordings written to {out}')


if __name__ == '__main__':
    if len(sys.argv) != 4:
        raise SystemExit(__doc__)
    main(*sys.argv[1:])
