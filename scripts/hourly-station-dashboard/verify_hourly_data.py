"""Check all published dashboard shards for consistent totals and observations."""
from collections import Counter, defaultdict
from datetime import date
from pathlib import Path
from sys import argv
import json


def load(path):
    return json.loads(path.read_text(encoding="utf-8"))


def check_hours(values, count):
    assert len(values) == 24
    assert all(value is None or (type(value) is int and value >= 0) for value in values)
    count.update(index for index, value in enumerate(values) if value is not None)


def main(folder):
    manifest = load(folder / "index.json")
    assert manifest["schemaVersion"] == 1
    stations = {code: city for code, city, district, name in manifest["stations"] if district and name}
    assert len(stations) == len(manifest["stations"])
    assert all(city in {"台北", "新北"} and code[:4] == ("5001" if city == "台北" else "5002") for code, city in stations.items())
    assert [row["date"] for row in manifest["days"]] == sorted({row["date"] for row in manifest["days"]})
    metrics = defaultdict(lambda: {"VDS": 0, "CPS": 0, "emptyVdsHours": 0})
    for summary in manifest["days"]:
        day = summary["date"]
        assert summary["file"] == f"{date.fromisoformat(day).isoformat()}.json"
        shard = load(folder / summary["file"])
        assert set(shard) == {"date", "holiday", "totals", "inventory", "usage"}
        assert (shard["date"], shard["holiday"], shard["totals"]) == (day, summary["holiday"], summary["totals"])
        assert type(shard["holiday"]) is bool and (date.fromisoformat(day).weekday() < 5 or shard["holiday"])
        assert bool(shard["inventory"]) is summary["inventory"]
        assert bool(shard["usage"]) is summary["usage"]
        inventory_actions = defaultdict(Counter)
        for records, label in ((shard["inventory"], "VDS"), (shard["usage"], "CPS")):
            codes = set()
            totals = Counter()
            for code, *series in records:
                assert code not in codes and code in stations, (day, label, code)
                codes.add(code)
                city = stations[code]
                assert len(series) == (2 if label == "VDS" else 1)
                for values in series:
                    check_hours(values, inventory_actions[city] if label == "VDS" else Counter())
                if label == "CPS":
                    assert None not in series[0]
                    totals[city] += sum(series[0])
            if label == "CPS":
                assert totals == shard["totals"], (day, totals, shard["totals"])
            for city in {stations[code] for code in codes}:
                metrics[f"{day[:7]} {city}"][label] += 1
                if label == "VDS":
                    metrics[f"{day[:7]} {city}"]["emptyVdsHours"] += 24 - len(inventory_actions[city])
    print(f"Verified {len(manifest['days'])} dates, {len(stations)} stations")
    print(json.dumps(metrics, ensure_ascii=False))


if __name__ == "__main__":
    main(Path(argv[1]))
