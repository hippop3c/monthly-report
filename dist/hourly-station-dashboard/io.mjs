// Spreadsheet processing runs locally. Uploaded workbooks are never sent to the site.
const excel = () => import('./vendor/xlsx-0.20.3.mjs');
const labels = {at: '在站車輛數', bound: '綁車數', total: '總車數', usage: '每小時用量'};
const hourHeaders = Array.from({length: 24}, (_, h) => String(h).padStart(2, '0') + ':00');
const districtByPrefix = {
  '500101': '大安區', '500103': '大同區', '500104': '士林區', '500105': '文山區',
  '500106': '中正區', '500107': '中山區', '500108': '內湖區', '500109': '北投區',
  '500110': '松山區', '500111': '南港區', '500112': '信義區', '500113': '萬華區', '500119': '臺大公館校區',
  '500201': '八里區', '500202': '三芝區', '500203': '三重區', '500205': '三峽區',
  '500206': '土城區', '500207': '中和區', '500209': '五股區', '500210': '永和區',
  '500211': '石門區', '500212': '石碇區', '500213': '平溪區', '500214': '汐止區',
  '500215': '金山區', '500216': '林口區', '500217': '坪林區', '500218': '板橋區',
  '500220': '泰山區', '500221': '烏來區', '500222': '貢寮區', '500223': '淡水區',
  '500224': '深坑區', '500225': '萬里區', '500226': '瑞芳區', '500227': '新店區',
  '500229': '新莊區', '500231': '樹林區', '500232': '雙溪區', '500233': '蘆洲區', '500234': '鶯歌區',
};
const blankHours = () => Array(24).fill(null);
const trim = value => String(value ?? '').trim();
const isBlank = value => ['', '-', '—'].includes(trim(value));
const key = value => trim(value).replace(/[\s\uFEFF]/g, '').toLowerCase();

function cityName(value) {
  const name = key(value).replace('臺', '台').replace(/市$/, '');
  return name === '台北' || name === '新北' ? name : null;
}

function dateTime(value, XLSX, date1904) {
  let parts;
  if (typeof value === 'number') {
    const d = XLSX.SSF.parse_date_code(value, {date1904});
    if (d) parts = [d.y, d.m, d.d, d.H, d.M, d.S];
  } else {
    const m = trim(value).match(/^(\d{4})[-/]([01]?\d)[-/]([0-3]?\d)(?:[ T]([0-2]?\d):([0-5]\d)(?::([0-5]\d)(?:\.\d+)?)?)?$/);
    if (m) parts = m.slice(1).map(part => part === undefined ? null : Number(part));
  }
  if (!parts) throw new Error('日期格式請使用 YYYY-MM-DD 或 YYYY-MM-DD HH:mm:ss');
  const [y, m, d, hour, minute, second] = parts;
  if (y < 1900 || m < 1 || m > 12 || d < 1 || d > new Date(Date.UTC(y, m, 0)).getUTCDate() ||
      (hour != null && (hour > 23 || minute > 59 || second > 59))) throw new Error('日期或時間超出範圍');
  return {date: `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`, hour, minute, second};
}

function explicitHour(value) {
  if (typeof value === 'number' && value > 0 && value < 1) {
    const hour = value * 24;
    if (Math.abs(hour - Math.round(hour)) < 1e-7) return Math.round(hour);
  }
  const m = trim(value).match(/^([0-2]?\d)(?:時|:00(?::00)?)?$/);
  if (!m || Number(m[1]) > 23) throw new Error('小時請填 0–23 或整點 HH:00');
  return Number(m[1]);
}

function count(value, label) {
  if (isBlank(value)) return null;
  const cleaned = trim(value).replace(/,/g, '');
  if (!/^\d+(?:\.0+)?$/.test(cleaned) || !Number.isSafeInteger(Number(cleaned))) {
    throw new Error(`${label}須為非負整數`);
  }
  return Number(cleaned);
}

function holidayValue(value) {
  if (isBlank(value)) return null;
  const text = key(value);
  if (['true', '1', 'yes', '假日', '是'].includes(text)) return true;
  if (['false', '0', 'no', '平日', '否'].includes(text)) return false;
  throw new Error('日別請填「平日」或「假日」');
}

function profile(header) {
  const titles = header.map(key);
  const index = (...options) => titles.findIndex(title => options.map(key).includes(title));
  const columns = {
    date: index('日期', '統計日期', '時間', '快照時間', 'timestamp'),
    hour: index('小時', '整點', '時段', 'hour'),
    code: index('場站代號', '場站代碼', '站點代碼', '站碼', '站點編號', 'stationId'),
    name: index('場站名稱', '站名', 'stationName'),
    city: index('城市', '縣市', '城市別', 'city'),
    district: index('行政區', 'district'),
    at: index('在站車輛數', '在站車數', '可借車數', 'at'),
    bound: index('綁車數', '一般綁車數', 'bound'),
    bind20: index('2.0一般綁車'),
    bind20e: index('2.0E一般綁車'),
    usage: index('用量', '借出次數', '小時用量', '每小時用量', 'usage'),
    total: index('全市日用量', '全市借出量', '當日全市用量', 'cityTotal'),
    holiday: index('日別', '平假日', '是否假日', 'holiday'),
    cpsTotal: index('總計'),
    hours: Array.from({length:24}, (_, h) => index(hourHeaders[h], h, String(h).padStart(2,'0'))),
  };
  const has = item => columns[item] !== -1;
  if (has('date') && !has('code') && has('city') && has('total')) return {...columns, type:'totals'};
  if (has('date') && has('code')) {
    if (has('cpsTotal') && columns.hours.every(i => i >= 0)) return {...columns, type:'cps'};
    if (has('at') || has('bound') || (has('bind20') && has('bind20e')) || has('usage')) return {...columns, type:'hourly'};
  }
  return null;
}

function slot(dayMap, date) {
  if (!dayMap.has(date)) dayMap.set(date, {date, inventory: new Map(), usage: new Map(), totals: {}});
  return dayMap.get(date);
}

function setSlot(map, id, hour, values, priority = 0) {
  if (!map.has(id)) map.set(id, values.map(blankHours));
  const metrics = map.get(id);
  values.forEach((value, metric) => {
    if (value == null) return;
    const existing = metrics[metric][hour];
    if (existing && existing.priority === priority && existing.value !== value) {
      throw new Error(`${id} ${hour}:00 有同時點的不同數值`);
    }
    if (!existing || existing.priority < priority) metrics[metric][hour] = {value, priority};
  });
}

const simpleSlots = slots => [...slots].map(([id, metrics]) => [id, ...metrics.map(values =>
  values.map(entry => entry?.value ?? null))]);

function rowStation(row, columns, stations) {
  const id = trim(row[columns.code]);
  if (/^500[12]99/.test(id) || /^(總計|小計|合計)$/.test(id)) return null;
  if (!/^500[12]\d{5}$/.test(id)) throw new Error('場站代號須為雙北公共站的 9 位站碼');
  const city = id.startsWith('5001') ? '台北' : '新北';
  if (row[columns.city] != null && trim(row[columns.city]) && cityName(row[columns.city]) !== city) {
    throw new Error('城市與場站代號不符');
  }
  const own = stations.get(id);
  stations.set(id, [id, city, trim(row[columns.district]) || own?.[2] || districtByPrefix[id.slice(0, 6)] || '',
    trim(row[columns.name]) || own?.[3] || '']);
  return id;
}

function borrow(value) {
  return count(trim(value).split('/')[0], 'CPS 借出次數') ?? 0;
}

function cpsType(name) {
  const clean = key(name);
  if (/yb20e|2[._-]?0e|電輔/.test(clean)) return 'electric';
  if (/yb20|2[._-]0|一般車/.test(clean)) return 'ordinary';
  throw new Error('CPS 檔名請標示車種 2.0 或 2.0E，並一起上傳兩個車種');
}

function combineCps(cps, dayMap) {
  const cityDays = new Map();
  for (const [k, parts] of cps) {
    const [date, id] = k.split(':');
    const cityDay = `${date}:${id.slice(0, 4)}`;
    if (!cityDays.has(cityDay)) cityDays.set(cityDay, new Set());
    for (const type of Object.keys(parts)) cityDays.get(cityDay).add(type);
  }
  for (const [cityDay, types] of cityDays) {
    if (types.size !== 2) {
      const [date, city] = cityDay.split(':');
      throw new Error(`${date} ${city === '5001' ? '台北' : '新北'} 缺少 2.0 或 2.0E 的 CPS 資料，請同批上傳相同範圍的兩份報表`);
    }
  }
  for (const [k, parts] of cps) {
    const [date, id] = k.split(':');
    const day = slot(dayMap, date);
    for (let h = 0; h < 24; h++) {
      setSlot(day.usage, id, h, [(parts.ordinary?.[h] ?? 0) + (parts.electric?.[h] ?? 0)]);
    }
  }
}

function applyRow(row, columns, context) {
  if (row.every(isBlank)) return false;
  const { XLSX, date1904, stations, dayMap, cps, fileName } = context;
  if (columns.type === 'totals') {
    const {date} = dateTime(row[columns.date], XLSX, date1904);
    const city = cityName(row[columns.city]);
    if (!city) throw new Error('城市請填台北或新北');
    const total = count(row[columns.total], '全市日用量');
    const holiday = holidayValue(row[columns.holiday]);
    const day = slot(dayMap, date);
    if (total != null) {
      if (day.totals[city] != null && total !== day.totals[city]) throw new Error(`${city} ${date} 有不同的全市日用量`);
      day.totals[city] = total;
    }
    if (holiday != null) {
      if (day.holiday != null && day.holiday !== holiday) throw new Error(`${date} 有不同日別`);
      day.holiday = holiday;
    }
    return total != null || holiday != null;
  }

  const id = rowStation(row, columns, stations);
  if (!id) return false;
  const time = dateTime(row[columns.date], XLSX, date1904);
  if (columns.type === 'cps') {
    const values = columns.hours.map(i => borrow(row[i]));
    if (values.reduce((sum, value) => sum + value, 0) !== borrow(row[columns.cpsTotal])) {
      throw new Error('CPS 逐小時借出加總與總計不符');
    }
    const k = `${time.date}:${id}`;
    const type = cpsType(fileName);
    if (!cps.has(k)) cps.set(k, {});
    const entry = cps.get(k);
    if (entry[type] && entry[type].some((value, h) => value !== values[h])) throw new Error('CPS 同站同日同車種資料不一致');
    entry[type] = values;
    return true;
  }

  const hasExplicitHour = columns.hour >= 0 && !isBlank(row[columns.hour]);
  if (time.minute != null && time.minute !== 0) return false;
  let hour;
  if (hasExplicitHour) {
    hour = explicitHour(row[columns.hour]);
    if (time.hour != null && time.hour !== hour && (time.hour !== 0 || time.minute !== 0 || time.second !== 0)) {
      throw new Error('日期時間與小時欄位不符');
    }
  } else {
    if (time.hour == null) throw new Error('請填整點時間或小時欄位');
    hour = time.hour;
  }
  const at = count(row[columns.at], '在站車輛數');
  let bound = count(row[columns.bound], '綁車數');
  if (columns.bound < 0 && columns.bind20 >= 0 && columns.bind20e >= 0) {
    const plain = count(row[columns.bind20], '2.0 一般綁車');
    const electric = count(row[columns.bind20e], '2.0E 一般綁車');
    if (plain != null && electric != null) bound = plain + electric;
  }
  const usage = count(row[columns.usage], '用量');
  if (at == null && bound == null && usage == null) return false;
  const day = slot(dayMap, time.date);
  if (at != null || bound != null) setSlot(day.inventory, id, hour, [at, bound], hasExplicitHour ? 60 : (time.second ?? 0));
  if (usage != null) setSlot(day.usage, id, hour, [usage], 60);
  return true;
}

function decodeCsv(bytes) {
  try { return new TextDecoder('utf-8', {fatal:true}).decode(bytes); }
  catch { return new TextDecoder('big5', {fatal:true}).decode(bytes); }
}

export async function importFiles(files) {
  const inputs = Array.from(files ?? []);
  if (!inputs.length) throw new Error('請選擇 Excel 或 CSV 檔');
  const XLSX = await excel();
  const stations = new Map();
  const dayMap = new Map();
  const cps = new Map();
  let ignoredRows = 0;

  for (const file of inputs) {
    const csv = /\.csv$/i.test(file.name);
    if (!csv && !/\.xlsx$/i.test(file.name)) throw new Error(`${file.name}：僅支援 .xlsx 與 .csv`);
    const bytes = await file.arrayBuffer();
    const book = XLSX.read(csv ? decodeCsv(bytes) : bytes, {type: csv ? 'string' : 'array', raw: true, dense: true});
    let recognized = false;
    for (const name of book.SheetNames) {
      const rows = XLSX.utils.sheet_to_json(book.Sheets[name], {header:1, defval:null, blankrows:true});
      const header = rows.slice(0, 12).findIndex(row => profile(row));
      if (header < 0) continue;
      recognized = true;
      const columns = profile(rows[header]);
      const context = {XLSX, date1904: book.Workbook?.WBProps?.date1904, stations, dayMap, cps, fileName: file.name};
      for (let row = header + 1; row < rows.length; row++) {
        try {
          if (!applyRow(rows[row], columns, context) && rows[row].some(value => !isBlank(value))) ignoredRows++;
        } catch (error) {
          throw new Error(`${file.name}／${name} 第 ${row + 1} 列：${error.message}`);
        }
      }
    }
    if (!recognized) throw new Error(`${file.name}：找不到 VDS、CPS 或上傳範本欄位`);
  }
  combineCps(cps, dayMap);
  const days = [...dayMap.values()].map(day => ({
    ...day, inventory: simpleSlots(day.inventory), usage: simpleSlots(day.usage),
  })).filter(day => day.inventory.length || day.usage.length || Object.keys(day.totals).length || day.holiday != null)
    .sort((a, b) => a.date.localeCompare(b.date));
  if (!days.length) throw new Error('檔案沒有可用的整點快照、用量或全市日用量');
  const stationIds = new Set(days.flatMap(day => [...day.inventory, ...day.usage].map(row => row[0])));
  const validStations = [...stations.values()].filter(([id]) => stationIds.has(id));
  return {stations: validStations, days, summary: {
    files: inputs.length, days: days.length, stations: validStations.length, ignoredRows,
    inventoryPoints: days.reduce((n, day) => n + day.inventory.reduce((sum, [, at, bound]) =>
      sum + at.reduce((count, value, h) => count + Number(value != null || bound[h] != null), 0), 0), 0),
    usagePoints: days.reduce((n, day) => n + day.usage.reduce((sum, [, hours]) => sum + hours.filter(value => value != null).length, 0), 0),
    cityTotals: days.reduce((n, day) => n + Object.keys(day.totals).length, 0),
  }};
}

function mergeMetric(before, next) {
  const byStation = new Map(before.map(([id, ...hours]) => [id, hours.map(values => [...values])]));
  for (const [id, ...hours] of next) {
    const saved = byStation.get(id) ?? hours.map(blankHours);
    hours.forEach((series, metric) => series.forEach((value, hour) => {
      if (value != null) saved[metric][hour] = value;
    }));
    byStation.set(id, saved);
  }
  return [...byStation].map(([id, series]) => [id, ...series]);
}

export function mergeManualData(before, batch) {
  const stations = new Map((before?.stations ?? []).map(row => [row[0], row]));
  for (const row of batch.stations) {
    const old = stations.get(row[0]);
    stations.set(row[0], row.map((value, column) => value || old?.[column] || ''));
  }
  const days = new Map((before?.days ?? []).map(day => [day.date, day]));
  for (const day of batch.days) {
    const old = days.get(day.date);
    days.set(day.date, {
      ...old, ...day, totals: {...old?.totals, ...day.totals},
      inventory: mergeMetric(old?.inventory ?? [], day.inventory),
      usage: mergeMetric(old?.usage ?? [], day.usage),
    });
  }
  return {stations: [...stations.values()], days: [...days.values()].sort((a, b) => a.date.localeCompare(b.date))};
}

function localData(mode, action) {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('monthly-report-hourly-station', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('uploads');
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const db = request.result;
      const tx = db.transaction('uploads', mode);
      let result;
      tx.oncomplete = () => { db.close(); resolve(result ?? null); };
      tx.onabort = () => { db.close(); reject(tx.error ?? new Error('無法儲存瀏覽器更新資料')); };
      const store = tx.objectStore('uploads');
      const current = store.get('manual');
      current.onsuccess = () => {
        try { result = action(store, current.result); }
        catch (error) { tx.abort(); reject(error); }
      };
    };
  });
}

export const loadManualData = () => localData('readonly', (_store, previous) => previous);
export const saveManualData = batch => localData('readwrite', (store, previous) => {
  const merged = mergeManualData(previous, batch);
  store.put(merged, 'manual');
  return merged;
});
export const clearManualData = () => localData('readwrite', store => { store.delete('manual'); });

function addSheet(XLSX, book, name, data, columns) {
  const sheet = XLSX.utils.aoa_to_sheet(data);
  sheet['!cols'] = columns.map(wch => ({wch}));
  XLSX.utils.book_append_sheet(book, sheet, name);
  return sheet;
}

function reportBook(XLSX, result, filters) {
  const book = XLSX.utils.book_new();
  const rows = result.rows ?? [];
  const head = ['期間', '開始日期', '結束日期', '類別', ...hourHeaders];
  const label = row => [String(row.period), row.start, row.end, labels[row.metric] ?? row.metric];
  const widths = [20, 12, 12, 17, ...hourHeaders.map(() => 10)];
  const values = addSheet(XLSX, book, '逐時平均', [head, ...rows.map(row => [...label(row), ...row.values])], widths);
  rows.forEach((row, y) => row.values.forEach((value, h) => {
    if (typeof value === 'number') values[XLSX.utils.encode_cell({r:y + 1,c:h + 4})].z = '0.00';
  }));
  addSheet(XLSX, book, '各整點有效日數', [head, ...rows.map(row => [...label(row), ...row.samples])], widths);
  const coverage = result.coverage ?? [];
  addSheet(XLSX, book, '資料涵蓋', [
    ['期間', '城市', '符合篩選日數', '有車輛數日數', '有用量日數', '天氣未判定日數'],
    ...coverage.map(row => [row.period, row.city, row.days, row.inventoryDays, row.usageDays, row.unknownWeatherDays]),
  ], [20, 10, 19, 18, 15, 19]);
  const selection = value => Array.isArray(value) ? (value.join('、') || '全部') : (value || '全部');
  addSheet(XLSX, book, '篩選條件', [
    ['條件','選擇'],
    ['城市',selection(filters.cities)], ['行政區',selection(filters.districts)],
    ['場站',selection(filters.stations)], ['天氣',filters.weather === 'good' ? '只看好天氣' : '不分天氣'],
    ['日別',({weekday:'平日',holiday:'假日'})[filters.dayType ?? filters.day] ?? '不分平假日'],
    ['資料版本',result.updatedAt ?? ''],
    ['好天氣門檻','台北全市日用量超過 200,000，新北超過 140,000。平假日同標準。'],
    ['綁車數','VDS 2.0 與 2.0E 一般綁車相加。'],
  ], [22, 84]);
  return book;
}

export async function downloadReport(result, filters = result.filters ?? {}) {
  const XLSX = await excel();
  const book = reportBook(XLSX, result, filters);
  const date = new Date().toLocaleDateString('sv-SE', {timeZone:'Asia/Taipei'});
  XLSX.writeFile(book, `站點逐時營運_${date}.xlsx`, {compression:true});
}

export async function downloadTemplate() {
  const XLSX = await excel();
  const book = XLSX.utils.book_new();
  addSheet(XLSX, book, '整點資料', [
    ['日期', '小時', '場站代號', '場站名稱', '城市', '行政區', '在站車輛數', '綁車數', '用量'],
  ], [14, 10, 15, 26, 10, 13, 15, 12, 12]);
  addSheet(XLSX, book, '全市日用量', [['日期', '城市', '全市日用量', '日別']], [14, 10, 16, 10]);
  addSheet(XLSX, book, '填寫說明', [
    ['欄位','填寫方式'],
    ['日期','YYYY-MM-DD。小時填 0–23。綁車數填兩車種一般綁車合計。'],
    ['整點資料','同一站同一日同一小時一列。缺值留白，有觀測到的 0 填 0。'],
    ['全市日用量','填雙車種合計借出量。另填日別「平日」或「假日」。'],
    ['VDS 原始檔','可直接上傳，保留分鐘為 00 的快照。'],
    ['CPS 原始檔','同批上傳同日期範圍的 2.0 和 2.0E 逐時報表，檔名標出車種。另填全市日用量以判定天氣。'],
  ], [22, 100]);
  XLSX.writeFile(book, '站點逐時資料_上傳範本.xlsx', {compression:true});
}
