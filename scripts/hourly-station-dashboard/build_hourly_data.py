"""Convert citywide VDS/CPS exports to the dashboard's per-day JSON files."""
from argparse import ArgumentParser
from collections import defaultdict
from concurrent.futures import ProcessPoolExecutor
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
import json
import re
from zipfile import ZipFile

from lxml import etree


VDS = re.compile(r"vds_(taipei|newtaipei)_(\d{4}-\d{2}-\d{2})\.xlsx$", re.I)
CPS = re.compile(r"cps_(taipei|newtaipei)_(yb20e?)_(\d{4}-\d{2}-\d{2})_(\d{4}-\d{2}-\d{2})\.xlsx$", re.I)
PREFIX_CITY = {"5001": "台北", "5002": "新北"}
SLUG_CITY = {"taipei": "台北", "newtaipei": "新北"}
EXCLUDE = ("500199", "500299")
NS = "{http://schemas.openxmlformats.org/spreadsheetml/2006/main}"
HOURS = [f"{h:02}" for h in range(24)]
VDS_FIELDS = ("日期", "場站代號", "場站名稱", "可借車數", "2.0一般綁車", "2.0E一般綁車")
CPS_FIELDS = ("時間", "場站代號", "場站名稱", *HOURS, "總計")
HOLIDAYS = {"2026-09-25", "2026-09-28", "2026-10-09", "2026-10-26", "2026-12-25"}


def valid_code(value):
    value = str(value or "").strip().removesuffix(".0")
    return value if re.fullmatch(r"500[12]\d{5}", value) and not value.startswith(EXCLUDE) else ""


def unpack_cell(cell, strings):
    kind = cell.get("t")
    if kind == "inlineStr":
        return "".join(text.text or "" for text in cell.iter(NS + "t"))
    value = cell.findtext(NS + "v")
    return strings[int(value)] if kind == "s" and value is not None else value


def workbook_rows(path, fields, timestamp_filter=None):
    with ZipFile(path) as archive:
        strings = []
        if "xl/sharedStrings.xml" in archive.namelist():
            root = etree.fromstring(archive.read("xl/sharedStrings.xml"))
            strings = ["".join(t.text or "" for t in element.iter(NS + "t")) for element in root]
        with archive.open("xl/worksheets/sheet1.xml") as handle:
            columns = None
            needed = None
            for _, row in etree.iterparse(handle, events=("end",), tag=NS + "row"):
                cells = {cell.get("r").rstrip("0123456789"): cell for cell in row if cell.tag == NS + "c"}
                if columns is None:
                    by_header = {unpack_cell(cell, strings): col for col, cell in cells.items()}
                    if not set(fields) <= by_header.keys():
                        raise ValueError(f"Unexpected worksheet headers in {path.name}")
                    columns = [by_header[field] for field in fields]
                    needed = columns[0]
                elif needed in cells:
                    timestamp = unpack_cell(cells[needed], strings)
                    if not timestamp_filter or timestamp_filter(timestamp):
                        yield [timestamp, *(unpack_cell(cells[col], strings) if col in cells else None for col in columns[1:])]
                row.clear()
                while row.getprevious() is not None:
                    del row.getparent()[0]


def integer(value, *, blank=0):
    if value in ("", None):
        return blank
    try:
        number = float(str(value).replace(",", "").strip())
    except ValueError:
        return None
    return int(number) if number >= 0 and number.is_integer() else None


def parse_vds(job):
    day, city, path = job
    observed = {}
    names = {}
    # VDS batches store collection seconds even for nominal HH:00 snapshots.
    # Minute 00 only, no substitution from neighboring minutes or half-hour.
    pattern = re.compile(rf"^{day}[ T]([01]\d|2[0-3]):00(?::[0-5]\d(?:\.\d+)?)?$")
    for when, code, name, bikes, binding20, binding20e in workbook_rows(path, VDS_FIELDS, lambda value: bool(pattern.fullmatch(value or ""))):
        code = valid_code(code)
        if not code or PREFIX_CITY[code[:4]] != city:
            continue
        hour = int(when[11:13])
        at = integer(bikes, blank=None)
        normal = [integer(binding20, blank=None), integer(binding20e, blank=None)]
        bound = sum(normal) if None not in normal else None
        if at is None and bound is None:
            continue
        names[code] = str(name or code)
        candidate = (when, at, bound)
        key = (code, hour)
        prior = observed.get(key)
        if prior is None or when > prior[0]:
            observed[key] = candidate
        elif when == prior[0] and candidate[1:] != prior[1:]:
            raise ValueError(f"Conflicting same-time VDS rows for {code} at {when}")
    rows = {}
    for (code, hour), (_, at, bound) in observed.items():
        slots = rows.setdefault(code, [[None] * 24, [None] * 24])
        slots[0][hour], slots[1][hour] = at, bound
    return day, city, rows, names


def borrowed(value):
    return integer(str(value).split("/", 1)[0]) if value is not None else 0


def parse_cps(job):
    city, bike, path, from_day, to_day = job
    days = defaultdict(dict)
    names = {}
    for when, code, name, *values in workbook_rows(path, CPS_FIELDS):
        day = str(when or "")[:10]
        code = valid_code(code)
        if not code or not from_day <= day <= to_day or PREFIX_CITY[code[:4]] != city:
            continue
        hours = [borrowed(value) for value in values[:-1]]
        total = borrowed(values[-1])
        if total is None or None in hours or sum(hours) != total:
            raise ValueError(f"CPS daily/hourly mismatch in {Path(path).name}: {day}, {code}")
        names[code] = str(name or code)
        current = days[day].get(code)
        days[day][code] = [x + y for x, y in zip(current, hours)] if current is not None else hours
    return city, bike, days, names


def candidate_files(paths, from_day, to_day):
    vds, cps = defaultdict(list), defaultdict(list)
    for path in paths:
        if not path.is_file():
            continue
        if match := VDS.fullmatch(path.name):
            slug, day = match.groups()
            if from_day <= day <= to_day:
                vds[(day, SLUG_CITY[slug])].append(path)
        elif match := CPS.fullmatch(path.name):
            slug, bike, first, last = match.groups()
            if first <= to_day and from_day <= last:
                cps[(SLUG_CITY[slug], bike, first, last)].append(path)
    inventory_jobs = [
        (day, city, max(options, key=lambda p: (p.stat().st_size, str(p))))
        for (day, city), options in sorted(vds.items())
    ]
    # Choose a single export for each city and vehicle type for each candidate
    # interval. Overlapping ranges are reconciled again by real station count.
    cps_jobs = [
        (city, bike, max(options, key=lambda p: (p.stat().st_size, str(p))), from_day, to_day)
        for (city, bike, first, last), options in sorted(cps.items())
    ]
    return inventory_jobs, cps_jobs


def atomic_json(path, data):
    temporary = path.with_suffix(".tmp")
    temporary.write_text(json.dumps(data, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    temporary.replace(path)


def registry_metadata(path, old):
    by_code = {row[0]: row[1:] for row in old}
    if path:
        for item in json.loads(path.read_text(encoding="utf-8-sig")):
            code = valid_code(item["code"])
            if code:
                by_code[code] = [PREFIX_CITY[code[:4]], item["district"], item["name"]]
    districts = {code[:6]: row[1] for code, row in sorted(by_code.items()) if row[1]}
    return by_code, districts


def assemble(args):
    from_day, to_day = args.start, args.end
    if date.fromisoformat(from_day) > date.fromisoformat(to_day):
        raise ValueError("Start must be on or before end")
    all_files = set()
    if args.input_list:
        all_files.update(Path(line) for line in args.input_list.read_text(encoding="utf-8-sig").splitlines() if line)
    for path in args.source:
        all_files.update(path.rglob("*.xlsx") if path.is_dir() else (path,))
    vds_jobs, cps_jobs = candidate_files(sorted(all_files), from_day, to_day)
    print(f"Parsing {len(vds_jobs)} VDS and {len(cps_jobs)} CPS exports", flush=True)
    args.output.mkdir(parents=True, exist_ok=True)
    manifest_path = args.output / "index.json"
    old = json.loads(manifest_path.read_text(encoding="utf-8")) if manifest_path.is_file() else {"days": [], "stations": []}
    registry, districts = registry_metadata(args.registry, old["stations"])
    manifest_days = {row["date"]: row for row in old["days"]}
    cps = {}
    inventory = defaultdict(dict)
    sources = defaultdict(dict)
    names = {}
    with ProcessPoolExecutor(max_workers=args.workers) as pool:
        for index, (city, bike, results, names_for_file) in enumerate(pool.map(parse_cps, cps_jobs), 1):
            names.update(names_for_file)
            for day, rows in results.items():
                key = (day, city, bike)
                if len(rows) > len(cps.get(key, {})):
                    cps[key] = rows
            if index % 10 == 0 or index == len(cps_jobs):
                print(f"Parsed CPS {index}/{len(cps_jobs)}", flush=True)
        for index, (day, city, rows, station_names) in enumerate(pool.map(parse_vds, vds_jobs), 1):
            names.update(station_names)
            if rows:
                inventory[day].update(rows)
                sources[day][city] = len(rows)
            if index % 10 == 0 or index == len(vds_jobs):
                print(f"Parsed VDS {index}/{len(vds_jobs)}", flush=True)

    all_station_ids = set()
    coverage = {}
    for day in sorted(set(inventory) | {key[0] for key in cps}):
        shard_path = args.output / f"{day}.json"
        old_day = json.loads(shard_path.read_text(encoding="utf-8")) if shard_path.is_file() else {}
        rows_vds = {row[0]: row[1:] for row in old_day.get("inventory", [])}
        for code, observed in inventory.get(day, {}).items():
            prior = rows_vds.get(code)
            rows_vds[code] = observed if prior is None else [
                [value if value is not None else previous for previous, value in zip(old_hours, new_hours)]
                for old_hours, new_hours in zip(prior, observed)
            ]
        usage = {row[0]: row[1] for row in old_day.get("usage", [])}
        totals = dict(old_day.get("totals", {}))
        for city in SLUG_CITY.values():
            regular = cps.get((day, city, "yb20"), {})
            electric = cps.get((day, city, "yb20e"), {})
            if not regular or not electric:
                continue
            # Avoid treating a sub-city CPS export as a full-city snapshot.
            if len(regular) < args.minimum_cps_stations or len(electric) < args.minimum_cps_stations:
                continue
            usage = {code: hours for code, hours in usage.items() if PREFIX_CITY[code[:4]] != city}
            city_codes = regular.keys() | electric.keys()
            for code in city_codes:
                usage[code] = [a + b for a, b in zip(regular.get(code, [0]*24), electric.get(code, [0]*24))]
            totals[city] = sum(sum(usage[code]) for code in city_codes)
        if not rows_vds and not usage:
            continue
        is_holiday = date.fromisoformat(day).weekday() >= 5 or day in HOLIDAYS or day in args.holiday
        payload = {
            "date": day, "totals": totals, "holiday": is_holiday,
            "inventory": [[code, *rows_vds[code]] for code in sorted(rows_vds)],
            "usage": [[code, usage[code]] for code in sorted(usage)],
        }
        coverage[day] = {
            "vds": sources[day],
            "cps": {city: sum(PREFIX_CITY[code[:4]] == city for code in usage) for city in totals},
            "totals": totals,
            "fullInventorySites": sum(all(v is not None for v in at + bound) for at, bound in rows_vds.values()),
        }
        atomic_json(shard_path, payload)
        all_station_ids.update(rows_vds)
        all_station_ids.update(usage)
        manifest_days[day] = {
            "date": day, "file": f"{day}.json", "totals": totals, "holiday": is_holiday,
            "inventory": bool(rows_vds), "usage": bool(usage),
        }
    for code in sorted(all_station_ids - registry.keys()):
        registry[code] = [PREFIX_CITY[code[:4]], districts.get(code[:6], "未分區"), names[code]]
    if not coverage:
        raise ValueError("No hourly data matched the requested dates and source formats")
    all_station_ids.update(row[0] for row in old["stations"])
    atomic_json(manifest_path, {
        "schemaVersion": 1, "updatedAt": datetime.now(timezone(timedelta(hours=8))).isoformat(timespec="seconds"),
        "stations": [[code, *values] for code, values in sorted(registry.items()) if code in all_station_ids],
        "days": sorted(manifest_days.values(), key=lambda row: row["date"]),
    })
    if args.coverage:
        atomic_json(args.coverage, coverage)
    print(f"Published {len(coverage)} data dates; manifest has {len(manifest_days)} dates", flush=True)


if __name__ == "__main__":
    cli = ArgumentParser(description=__doc__)
    cli.add_argument("--start", required=True)
    cli.add_argument("--end", required=True)
    cli.add_argument("--source", action="append", type=Path, default=[], help="VDS/CPS file or export directory; repeatable")
    cli.add_argument("--input-list", type=Path, help="UTF-8 list of paths, one per line")
    cli.add_argument("--registry", type=Path, help="Public station roster JSON")
    cli.add_argument("--output", type=Path, required=True)
    cli.add_argument("--coverage", type=Path, help="Optional internal QA summary")
    cli.add_argument("--workers", type=int, default=2)
    cli.add_argument("--minimum-cps-stations", type=int, default=1000)
    cli.add_argument("--holiday", action="append", default=[], help="Additional YYYY-MM-DD public holiday")
    assemble(cli.parse_args())
