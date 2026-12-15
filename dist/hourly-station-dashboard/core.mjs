const DAY_MS = 86400000;
const HOURS = 24;
const THRESHOLDS = { 台北: 200000, 新北: 140000 };
const METRICS = ['at', 'bound', 'total', 'usage'];
const DATA_URL = new URL('./data/', import.meta.url);
const DAY_FILE = /^\d{4}-\d{2}-\d{2}\.json$/;

export function normalizeCity(value) {
  const city = String(value ?? '').trim().replace('臺', '台').replace(/市$/, '');
  return city === '台北' || city === '新北' ? city : '';
}

function dayTime(date) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date))) return NaN;
  const time = Date.parse(`${date}T00:00:00Z`);
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === date ? time : NaN;
}

export function addDays(date, amount) {
  const time = dayTime(date);
  return Number.isFinite(time) ? new Date(time + amount * DAY_MS).toISOString().slice(0, 10) : '';
}

const validNumber = value => Number.isFinite(value) && value >= 0;
const blankHours = () => Array(HOURS).fill(null);

function normalizeStation(tuple) {
  const [id, city, district, name] = tuple;
  return { id: String(id), city: normalizeCity(city), district: String(district || '未分類'), name: String(name || id) };
}

function normalizeTotals(totals) {
  return Object.fromEntries(Object.entries(totals ?? {}).flatMap(([city, value]) => {
    const key = normalizeCity(city);
    return key && validNumber(value) ? [[key, value]] : [];
  }));
}

function mergeRows(base = [], manual = [], seriesCount) {
  if (!manual.length) return base;
  const byId = new Map(base.map(row => [String(row[0]), row]));
  for (const [rawId, ...series] of manual) {
    const id = String(rawId);
    const previous = byId.get(id);
    const merged = series.slice(0, seriesCount).map((values, index) =>
      (values ?? blankHours()).map((value, hour) => validNumber(value) ? value : previous?.[index + 1]?.[hour] ?? null));
    byId.set(id, [id, ...merged]);
  }
  return [...byId.values()];
}

function combineDay(published, manual) {
  if (!published) return manual;
  if (!manual) return published;
  return {
    date: published.date,
    holiday: manual.holiday ?? published.holiday,
    inventory: mergeRows(published.inventory, manual.inventory, 2),
    usage: mergeRows(published.usage, manual.usage, 1),
    totals: { ...normalizeTotals(published.totals), ...normalizeTotals(manual.totals) },
  };
}

export function createStore({ fetcher = globalThis.fetch, dataUrl = DATA_URL } = {}) {
  let manifest = { stations: [], days: [], updatedAt: null };
  let manual = { stations: [], days: [] };
  let sourceDays = new Map();
  let importedDays = new Map();
  const cache = new Map();
  let pendingRefresh;

  async function loadJson(url, options) {
    const response = await fetcher(url, options);
    if (!response.ok) throw new Error(`無法載入 ${url.pathname.split('/').at(-1)}（${response.status}）`);
    return response.json();
  }

  function refresh() {
    if (pendingRefresh) return pendingRefresh;
    pendingRefresh = (async () => {
      const url = new URL('index.json', dataUrl);
      const next = await loadJson(url, { cache: 'no-store' });
      if (next.schemaVersion !== 1 || !Array.isArray(next.stations) || !Array.isArray(next.days)) {
        throw new Error('網站資料格式不符');
      }
      const entries = new Map();
      for (const entry of next.days) {
        if (!Number.isFinite(dayTime(entry.date)) || !DAY_FILE.test(entry.file) || entry.file !== `${entry.date}.json` || entries.has(entry.date)) {
          throw new Error('網站資料日期索引不符');
        }
        entries.set(entry.date, { ...entry, totals: normalizeTotals(entry.totals) });
      }
      const changed = manifest.updatedAt !== next.updatedAt;
      if (changed) cache.clear();
      manifest = next;
      sourceDays = entries;
      return changed;
    })().finally(() => { pendingRefresh = null; });
    return pendingRefresh;
  }

  function setManual(data) {
    manual = { stations: data?.stations ?? [], days: data?.days ?? [] };
    importedDays = new Map(manual.days.map(day => [day.date, day]));
  }

  async function load(date) {
    const entry = sourceDays.get(date);
    const imported = importedDays.get(date);
    if (!entry) return imported ?? null;
    const revision = entry.revision ?? manifest.updatedAt ?? '';
    const key = `${date}:${revision}`;
    if (!cache.has(key)) {
      const url = new URL(entry.file, dataUrl);
      if (revision) url.searchParams.set('v', revision);
      const read = loadJson(url).then(day => {
        if (day.date !== date) throw new Error(`日期與資料不符（${date}）`);
        return day;
      }).catch(error => { cache.delete(key); throw error; });
      cache.set(key, read);
      if (cache.size > 24) cache.delete(cache.keys().next().value);
    }
    return combineDay(await cache.get(key), imported);
  }

  return {
    refresh, setManual, load,
    get updatedAt() { return manifest.updatedAt; },
    get stations() {
      const rows = new Map(manifest.stations.map(tuple => [String(tuple[0]), normalizeStation(tuple)]));
      for (const tuple of manual.stations) {
        const station = normalizeStation(tuple);
        const existing = rows.get(station.id);
        rows.set(station.id, {
          id: station.id, city: station.city || existing?.city,
          district: station.district === '未分類' ? existing?.district ?? station.district : station.district,
          name: station.name === station.id ? existing?.name ?? station.name : station.name,
        });
      }
      return [...rows.values()].filter(station => station.city).sort((a, b) =>
        a.city.localeCompare(b.city, 'zh-Hant') || a.district.localeCompare(b.district, 'zh-Hant') || a.name.localeCompare(b.name, 'zh-Hant'));
    },
    get days() {
      const rows = new Map(sourceDays);
      for (const day of manual.days) {
        const original = rows.get(day.date);
        rows.set(day.date, {
          ...original, date: day.date, holiday: day.holiday ?? original?.holiday,
          totals: { ...original?.totals, ...normalizeTotals(day.totals) },
          inventory: Boolean(original?.inventory || day.inventory?.length), usage: Boolean(original?.usage || day.usage?.length),
        });
      }
      return [...rows.values()].sort((a, b) => a.date.localeCompare(b.date));
    },
  };
}

function newMetrics() {
  return Object.fromEntries(METRICS.map(metric => [metric, { sums: new Float64Array(HOURS), counts: new Uint32Array(HOURS), sites: 0 }]));
}

function addSeries(metrics, metric, series) {
  if (!series?.some(validNumber)) return;
  metrics[metric].sites++;
  for (let hour = 0; hour < HOURS; hour++) {
    const value = series?.[hour];
    if (validNumber(value)) {
      metrics[metric].sums[hour] += value;
      metrics[metric].counts[hour]++;
    }
  }
}

function completeHour(metric, hour) {
  return metric.sites > 0 && metric.counts[hour] === metric.sites;
}

function stationTotals(day, stationCity, eligible) {
  const byCity = new Map([...eligible].map(city => [city, newMetrics()]));
  for (const [id, at, bound] of day.inventory ?? []) {
    const metrics = byCity.get(stationCity.get(String(id)));
    if (!metrics) continue;
    addSeries(metrics, 'at', at);
    addSeries(metrics, 'bound', bound);
    const combined = blankHours().map((_, hour) =>
      validNumber(at?.[hour]) && validNumber(bound?.[hour]) ? at[hour] + bound[hour] : null);
    addSeries(metrics, 'total', combined);
  }
  for (const [id, usage] of day.usage ?? []) {
    const metrics = byCity.get(stationCity.get(String(id)));
    if (metrics) addSeries(metrics, 'usage', usage);
  }
  return byCity;
}

function isHoliday(entry) {
  if (typeof entry.holiday === 'boolean') return entry.holiday;
  const day = new Date(dayTime(entry.date)).getUTCDay();
  return day === 0 || day === 6;
}

function selectedDays(entries, periods, cities, filters) {
  const selections = new Map();
  for (const entry of entries) {
    if (filters.dayType === 'weekday' && isHoliday(entry) || filters.dayType === 'holiday' && !isHoliday(entry)) continue;
    const eligible = new Set();
    for (const city of cities) {
      const total = entry.totals?.[city];
      const unknown = filters.weather === 'good' && !validNumber(total);
      const included = !unknown && (filters.weather !== 'good' || total > THRESHOLDS[city]);
      for (const period of periods) {
        if (entry.date < period.start || entry.date > period.end) continue;
        const coverage = period.cities.get(city).coverage;
        if (unknown) coverage.unknownWeatherDays++;
        if (included) {
          coverage.days++;
          eligible.add(city);
        }
      }
    }
    if (eligible.size && (entry.inventory || entry.usage)) selections.set(entry.date, eligible);
  }
  return selections;
}

export async function query(store, filters) {
  const { cities = [], districts = [], stations = [], periods = [] } = filters;
  const citySet = new Set(cities.map(normalizeCity));
  const districtSet = new Set(districts);
  const stationSet = new Set(stations.map(String));
  const stationCity = new Map(store.stations.filter(station =>
    (!citySet.size || citySet.has(station.city)) && (!districtSet.size || districtSet.has(station.district))
    && (!stationSet.size || stationSet.has(station.id))).map(station => [station.id, station.city]));
  const activeCities = [...new Set(stationCity.values())];
  const windows = periods.map(({ start, end, label }, index) => {
    if (!Number.isFinite(dayTime(start)) || !Number.isFinite(dayTime(end)) || start > end) {
      throw new Error(`請檢查第 ${index + 1} 組的起訖日期`);
    }
    const period = label || `${start}–${end}`;
    return {
      start, end, period,
      cities: new Map(activeCities.map(city => [city, {
        metrics: newMetrics(), coverage: { period, city, days: 0, inventoryDays: 0, usageDays: 0, unknownWeatherDays: 0 },
      }])),
    };
  });
  const byDate = [...selectedDays(store.days, windows, activeCities, filters)];
  for (let index = 0; index < byDate.length; index += 6) {
    const batch = byDate.slice(index, index + 6);
    await Promise.all(batch.map(async ([date, eligible]) => {
      const day = await store.load(date);
      if (!day) return;
      const citySums = stationTotals(day, stationCity, eligible);
      for (const window of windows) {
        if (date < window.start || date > window.end) continue;
        for (const [city, daily] of citySums) {
          const { metrics, coverage } = window.cities.get(city);
          if (daily.at.counts.some((_, hour) => completeHour(daily.at, hour))
            || daily.bound.counts.some((_, hour) => completeHour(daily.bound, hour))) coverage.inventoryDays++;
          if (daily.usage.counts.some((_, hour) => completeHour(daily.usage, hour))) coverage.usageDays++;
          for (const metric of METRICS) {
            for (let hour = 0; hour < HOURS; hour++) {
              if (!completeHour(daily[metric], hour)) continue;
              metrics[metric].sums[hour] += daily[metric].sums[hour];
              metrics[metric].counts[hour]++;
            }
          }
        }
      }
    }));
  }
  const rows = windows.flatMap(({ period, start, end, cities: cityMetrics }) => METRICS.map(metric => {
    const values = blankHours();
    const samples = Array(HOURS).fill(0);
    const contributed = new Uint32Array(HOURS);
    for (const { metrics } of cityMetrics.values()) {
      for (let hour = 0; hour < HOURS; hour++) {
        const count = metrics[metric].counts[hour];
        if (!count) continue;
        values[hour] = (values[hour] ?? 0) + metrics[metric].sums[hour] / count;
        samples[hour] += count;
        contributed[hour]++;
      }
    }
    for (let hour = 0; hour < HOURS; hour++) {
      if (contributed[hour] !== cityMetrics.size) {
        values[hour] = null;
        samples[hour] = 0;
      }
    }
    return { period, start, end, metric, values, samples };
  }));
  const coverage = windows.flatMap(window => [...window.cities.values()].map(item => item.coverage));
  return { rows, coverage, filters, updatedAt: store.updatedAt };
}
