import { createStore, query } from './core.mjs';
import { importFiles, saveManualData, loadManualData, downloadReport, downloadTemplate } from './io.mjs';

const el = id => document.getElementById(id);
const store = createStore();
const PERIOD_COLORS = ['#216a9b', '#b44c35', '#248164', '#7a539f', '#906126', '#a23e75', '#396276', '#ce6b27'];
const METRICS = {
  at: { label: '在站車輛數', dash: [], unit: '輛' },
  bound: { label: '綁車數', dash: [2, 5], style: 'dotted', unit: '輛' },
  total: { label: '總車輛數', dash: [9, 5], style: 'dashed', unit: '輛' },
  usage: { label: '借出用量', style: 'bar', unit: '次' },
};
const HOURS = Array.from({ length: 24 }, (_, h) => String(h).padStart(2, '0'));
const number = new Intl.NumberFormat('zh-TW', { maximumFractionDigits: 2 });
const integer = new Intl.NumberFormat('zh-TW', { maximumFractionDigits: 0 });
const sorter = new Intl.Collator('zh-Hant-TW', { numeric: true });
const fields = {};
let periods = [];
let lastResult;
let lastFilters;
let queryGeneration = 0;
let refreshing = false;
let uploading = false;
let localData = null;
const chartCleanup = new Map();

function make(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

function label(parent, heading, control) {
  const field = make('label', 'field');
  field.append(make('span', null, heading), control);
  parent.append(field);
}

function colorFor(index) {
  return PERIOD_COLORS[index] ?? `hsl(${Math.round((index * 137.508) % 360)} 63% 38%)`;
}

function setStatus(target, message, error = false) {
  target.textContent = message;
  target.classList.toggle('is-error', error);
}

function showFileStatus(message, error = false) { setStatus(el('upload-status'), message, error); }

function makeChoice(id, title, full, onChange) {
  const host = el(`${id}-field`);
  const name = make('span', 'field-label', title);
  name.id = `${id}-label`;
  const details = make('details', 'choice');
  const trigger = make('summary', 'choice-trigger');
  trigger.setAttribute('aria-labelledby', `${name.id} ${id}-caption`);
  const value = make('span', null, full);
  value.id = `${id}-caption`;
  trigger.append(value);
  const menu = make('div', 'choice-popover');
  const search = make('input');
  search.type = 'search';
  search.placeholder = `搜尋${title}`;
  search.setAttribute('aria-label', `搜尋${title}`);
  const all = make('button', 'button button-secondary choice-all', `全選${title}`);
  all.type = 'button';
  const list = make('div', 'choice-list');
  const count = make('div', 'choice-count');
  menu.append(search, all, list, count);
  details.append(trigger, menu);
  host.append(name, details);

  let items = [];
  let selected = new Set();
  const draw = () => {
    const term = search.value.trim().toLowerCase();
    const matches = term ? items.filter(item => item.search.includes(term)) : items;
    const shown = matches.slice(0, 160);
    list.replaceChildren();
    const fragment = document.createDocumentFragment();
    for (const item of shown) {
      const row = make('label', 'choice-option');
      const input = make('input');
      input.type = 'checkbox';
      input.value = item.value;
      input.checked = selected.has(item.value);
      row.append(input, make('span', null, item.label));
      fragment.append(row);
    }
    if (!matches.length) fragment.append(make('div', 'choice-empty', '沒有符合的選項'));
    list.append(fragment);
    count.textContent = matches.length > shown.length ? `顯示前 ${shown.length} 筆，共 ${integer.format(matches.length)} 筆。可搜尋縮小範圍。` : '';
    search.hidden = items.length < 10;
    all.disabled = !items.length;
  };
  const updateCaption = () => {
    value.textContent = selected.size === 0 ? full : selected.size === 1
      ? items.find(item => selected.has(item.value))?.short ?? full
      : `已選 ${integer.format(selected.size)} ${title === '站點' ? '站' : '項'}`;
    all.setAttribute('aria-pressed', String(!selected.size));
  };
  const update = () => { updateCaption(); onChange?.(); };
  all.addEventListener('click', () => { selected.clear(); draw(); update(); });
  search.addEventListener('input', draw);
  list.addEventListener('change', event => {
    const checkbox = event.target;
    if (checkbox instanceof HTMLInputElement) {
      if (checkbox.checked) selected.add(checkbox.value);
      else selected.delete(checkbox.value);
      if (selected.size === items.length) { selected.clear(); draw(); }
      update();
    }
  });
  details.addEventListener('toggle', () => {
    if (!details.open) return;
    for (const other of document.querySelectorAll('.choice[open]')) if (other !== details) other.open = false;
    if (!search.hidden) search.focus();
  });
  details.addEventListener('keydown', event => {
    if (event.key === 'Escape' && details.open) { details.open = false; trigger.focus(); }
  });
  return {
    get values() { return [...selected]; },
    setValues(values) {
      const valid = new Set(items.map(item => item.value));
      selected = new Set(values.filter(key => valid.has(key)));
      draw();
      updateCaption();
    },
    setItems(next) {
      items = next.map(item => ({ ...item, search: `${item.value} ${item.label}`.toLowerCase() }));
      const valid = new Set(items.map(item => item.value));
      selected = new Set([...selected].filter(key => valid.has(key)));
      if (selected.size === items.length) selected.clear();
      draw();
      updateCaption();
    },
  };
}

function basicOption(value) { return { value, label: value, short: value }; }

function filteredStations() {
  const city = new Set(fields.city.values);
  return store.stations.filter(station => !city.size || city.has(station.city));
}

function updateStations() {
  const district = new Set(fields.district.values);
  fields.station.setItems(filteredStations().filter(station => !district.size || district.has(station.district))
    .sort((a, b) => sorter.compare(a.district, b.district) || sorter.compare(a.name, b.name))
    .map(station => ({ value: station.id, label: `${station.name}（${station.district || station.city}）`, short: station.name })));
}

function updateDistricts() {
  fields.district.setItems([...new Set(filteredStations().map(s => s.district).filter(Boolean))].sort(sorter.compare).map(basicOption));
  updateStations();
}

function updateSelects() {
  fields.city.setItems(['台北', '新北'].map(basicOption));
  updateDistricts();
}

function defaultPeriods() {
  const dates = store.days.map(entry => entry.date).sort();
  if (!dates.length) return [{ start: '', end: '' }];
  const monthRanges = new Map();
  for (const date of dates) {
    const month = date.slice(0, 7);
    const current = monthRanges.get(month);
    if (current) current.end = date;
    else monthRanges.set(month, { start: date, end: date });
  }
  const ranges = [...monthRanges.values()];
  const completed = ranges.filter(range => range.end.slice(0, 7) < dates.at(-1).slice(0, 7));
  return (completed.length >= 3 ? completed : ranges).slice(-3);
}

function renderPeriods() {
  const host = el('periods');
  host.replaceChildren();
  periods.forEach((period, index) => {
    const card = make('div', 'period-card');
    card.style.setProperty('--period-color', colorFor(index));
    card.setAttribute('role', 'group');
    card.setAttribute('aria-label', `期間 ${index + 1}`);
    const heading = make('div', 'period-card-header');
    const legend = make('span', 'field-label', `期間 ${index + 1}`);
    const remove = make('button', 'remove-period', '×');
    remove.type = 'button';
    remove.disabled = periods.length < 2;
    remove.setAttribute('aria-label', `刪除期間 ${index + 1}`);
    remove.addEventListener('click', () => { periods.splice(index, 1); renderPeriods(); });
    heading.append(legend, remove);
    const dates = make('div', 'date-fields');
    for (const [key, caption] of [['start', '開始日期'], ['end', '結束日期']]) {
      const input = make('input');
      input.type = 'date';
      input.required = true;
      input.value = period[key];
      input.dataset.periodDate = `${index}:${key}`;
      input.addEventListener('input', () => {
        period[key] = input.value;
        dates.querySelectorAll('input').forEach(field => field.setCustomValidity(''));
      });
      label(dates, caption, input);
    }
    card.append(heading, dates);
    host.append(card);
  });
}

function periodText(row) { return row.start === row.end ? row.start : `${row.start} 至 ${row.end}`; }
function periodIndices(rows) {
  return new Map([...new Set(rows.map(row => row.period))].map((period, index) => [period, index]));
}

function tableHeaderRow() {
  const heading = make('tr');
  for (const text of ['比較期間', '類別', ...HOURS.map(hour => `${hour}:00`)]) {
    const cell = make('th', null, text);
    cell.scope = 'col';
    heading.append(cell);
  }
  return heading;
}

function renderTable(rows, palette) {
  const table = el('results-table');
  table.tHead.replaceChildren(tableHeaderRow());
  const body = table.tBodies[0];
  body.replaceChildren();
  if (!rows.length) {
    const line = make('tr', 'empty-row');
    const message = make('td', null, '目前沒有符合條件的資料。');
    message.colSpan = HOURS.length + 2;
    line.append(message);
    body.append(line);
    return;
  }
  for (const row of rows) {
    const metric = METRICS[row.metric];
    if (!metric) continue;
    const tr = make('tr');
    tr.style.setProperty('--period-color', colorFor(palette.get(row.period)));
    const period = make('td');
    const start = make('time', null, row.start);
    start.dateTime = row.start;
    period.append(start);
    if (row.start !== row.end) {
      const end = make('time', null, row.end);
      end.dateTime = row.end;
      period.append(' 至 ', end);
    }
    tr.append(period, make('td', null, `${metric.label}（${metric.unit}）`));
    row.values.forEach((value, hour) => {
      const cell = make('td', null, Number.isFinite(value) ? number.format(value) : '—');
      const samples = row.samples?.[hour];
      if (Number.isFinite(samples) && Number.isFinite(value)) cell.title = `有效城市日 ${integer.format(samples)} 筆`;
      tr.append(cell);
    });
    body.append(tr);
  }
}

function niceStep(maximum) {
  const base = 10 ** Math.floor(Math.log10(maximum / 5));
  return ([1, 2, 2.5, 5, 10].find(value => value * base >= maximum / 5) ?? 10) * base;
}

function drawChart(container, rows, palette, isUsage) {
  chartCleanup.get(container)?.();
  chartCleanup.delete(container);
  container.replaceChildren();
  const series = rows.filter(row => row.values.some(Number.isFinite)).map(row => ({
    ...row, ...METRICS[row.metric], color: colorFor(palette.get(row.period)), visible: true,
  }));
  if (!series.length) { container.append(make('p', 'empty', '目前沒有符合條件的資料。')); return; }

  const legend = make('div', 'chart-legend');
  legend.setAttribute('aria-label', '圖例，可切換系列');
  const scroll = make('div', 'chart-scroll');
  scroll.tabIndex = 0;
  scroll.setAttribute('role', 'region');
  scroll.setAttribute('aria-label', '24 小時圖表，可橫向捲動');
  const stage = make('div', 'chart-stage');
  const canvas = make('canvas');
  canvas.setAttribute('role', 'img');
  canvas.setAttribute('aria-label', isUsage ? '依比較期間分組的逐小時用量直方圖。數值請參考每小時平均表。' : '依比較期間和車輛類別區分的逐小時折線圖。數值請參考每小時平均表。');
  const tooltip = make('div', 'chart-tooltip');
  tooltip.hidden = true;
  const context = canvas.getContext('2d');
  stage.append(canvas, tooltip);
  scroll.append(stage);
  container.append(legend, scroll);

  let bounds;
  let hoverHour = null;
  const draw = () => {
    const width = stage.clientWidth;
    const height = stage.clientHeight;
    if (!width || !height || !context) return;
    const scale = window.devicePixelRatio || 1;
    canvas.width = Math.round(width * scale);
    canvas.height = Math.round(height * scale);
    context.setTransform(scale, 0, 0, scale, 0, 0);
    const enabled = series.filter(row => row.visible);
    const maxValue = enabled.reduce((max, row) => row.values.reduce((acc, value) => Number.isFinite(value) ? Math.max(acc, value) : acc, max), 0);
    const step = niceStep(maxValue || 5);
    const ticks = Math.max(1, Math.ceil(maxValue / step)) || 5;
    const topValue = step * ticks;
    context.font = '12px "Microsoft JhengHei", system-ui, sans-serif';
    const left = Math.max(58, context.measureText(number.format(topValue)).width + 20);
    bounds = { left, right: width - 15, top: 27, bottom: height - 35, width, height };
    const { right, top, bottom } = bounds;
    const spacing = (right - left) / (isUsage ? 24 : 23);
    const x = hour => left + (hour + (isUsage ? .5 : 0)) * spacing;
    const y = value => bottom - value / topValue * (bottom - top);
    bounds.x = x;
    bounds.spacing = spacing;

    context.lineWidth = 1;
    context.textBaseline = 'middle';
    for (let tick = 0; tick <= ticks; tick++) {
      const coordinate = y(tick * step);
      context.strokeStyle = '#dbe6ec';
      context.beginPath();
      context.moveTo(left, coordinate);
      context.lineTo(right, coordinate);
      context.stroke();
      context.textAlign = 'right';
      context.fillStyle = '#506676';
      context.fillText(number.format(tick * step), left - 10, coordinate);
    }
    context.textAlign = 'left';
    context.fillText(isUsage ? '次' : '輛', 6, 10);
    context.textAlign = 'center';
    const hourInterval = width < 450 ? 4 : width < 690 ? 2 : 1;
    for (let hour = 0; hour < HOURS.length; hour += hourInterval) context.fillText(HOURS[hour], x(hour), bottom + 16);
    if (hourInterval > 1) context.fillText(HOURS[23], x(23), bottom + 16);

    if (hoverHour !== null) {
      context.fillStyle = '#153b5610';
      context.fillRect(x(hoverHour) - spacing / 2, top, spacing, bottom - top);
    }

    context.save();
    context.beginPath();
    context.rect(left - 3, top - 4, right - left + 6, bottom - top + 7);
    context.clip();
    enabled.forEach((row, seriesIndex) => {
      context.strokeStyle = row.color;
      context.fillStyle = row.color;
      if (isUsage) {
        const bar = spacing * .75 / enabled.length;
        const offset = -bar * enabled.length / 2 + bar * seriesIndex;
        row.values.forEach((value, hour) => {
          if (Number.isFinite(value)) context.fillRect(x(hour) + offset, y(value), Math.max(.6, bar - 1), Math.max(.65, bottom - y(value)));
        });
        return;
      }
      context.lineWidth = row.metric === 'total' ? 2.4 : 2;
      context.setLineDash(row.dash);
      context.lineCap = 'round';
      context.lineJoin = 'round';
      context.beginPath();
      let previous = false;
      row.values.forEach((value, hour) => {
        if (!Number.isFinite(value)) { previous = false; return; }
        if (previous) context.lineTo(x(hour), y(value));
        else context.moveTo(x(hour), y(value));
        previous = true;
      });
      context.stroke();
      row.values.forEach((value, hour) => {
        if (Number.isFinite(value) && (hoverHour === hour || !Number.isFinite(row.values[hour - 1]) && !Number.isFinite(row.values[hour + 1]))) {
          context.beginPath();
          context.arc(x(hour), y(value), 3.1, 0, Math.PI * 2);
          context.fill();
        }
      });
    });
    context.restore();
  };

  for (const row of series) {
    const button = make('button');
    button.type = 'button';
    button.setAttribute('aria-pressed', 'true');
    const swatch = make('span', `legend-swatch ${row.style ?? ''}`);
    swatch.style.setProperty('--series-color', row.color);
    swatch.setAttribute('aria-hidden', 'true');
    button.append(swatch, make('span', null, `${periodText(row)} ${isUsage ? '' : row.label}`.trim()));
    button.addEventListener('click', () => {
      row.visible = !row.visible;
      button.setAttribute('aria-pressed', String(row.visible));
      draw();
    });
    legend.append(button);
  }

  canvas.addEventListener('pointermove', event => {
    if (!bounds) return;
    const rect = canvas.getBoundingClientRect();
    const offset = event.clientX - rect.left;
    const offsetY = event.clientY - rect.top;
    if (offset < bounds.left || offset > bounds.right || offsetY > bounds.bottom || offsetY < bounds.top) {
      if (hoverHour !== null) { hoverHour = null; tooltip.hidden = true; draw(); }
      return;
    }
    const closest = Math.min(23, Math.max(0, Math.round((offset - bounds.x(0)) / bounds.spacing)));
    if (closest === hoverHour) return;
    hoverHour = closest;
    draw();
    tooltip.replaceChildren(make('strong', null, `${HOURS[closest]}:00`));
    for (const row of series.filter(item => item.visible && Number.isFinite(item.values[closest]))) {
      const sample = row.samples?.[closest];
      const marker = Number.isFinite(sample) ? `（${integer.format(sample)} 城市日）` : '';
      tooltip.append(make('p', null, `${periodText(row)} ${isUsage ? '' : row.label + ' '}${number.format(row.values[closest])} ${row.unit}${marker}`));
    }
    if (tooltip.childElementCount === 1) tooltip.append(make('p', null, '無有效資料'));
    tooltip.hidden = false;
    tooltip.style.left = `${Math.min(Math.max(0, bounds.x(closest) + 10), bounds.width - tooltip.offsetWidth - 4)}px`;
    tooltip.style.top = `${Math.max(4, Math.min(offsetY + 10, bounds.height - tooltip.offsetHeight - 4))}px`;
  });
  canvas.addEventListener('pointerleave', () => { hoverHour = null; tooltip.hidden = true; draw(); });
  const observer = new ResizeObserver(draw);
  observer.observe(stage);
  chartCleanup.set(container, () => observer.disconnect());
  draw();
}

function showResults(result) {
  const palette = periodIndices(result.rows);
  renderTable(result.rows, palette);
  drawChart(el('inventory-chart'), result.rows.filter(row => row.metric !== 'usage'), palette, false);
  drawChart(el('usage-chart'), result.rows.filter(row => row.metric === 'usage'), palette, true);
  const coverage = result.coverage ?? [];
  const shown = coverage.filter(row => row.inventoryDays || row.usageDays);
  const allData = result.rows.some(row => row.values.some(Number.isFinite));
  const details = shown.map(row => `期間 ${(palette.get(row.period) ?? 0) + 1} ${row.city}：車輛 ${row.inventoryDays ?? 0} 日、用量 ${row.usageDays ?? 0} 日`);
  const unknown = coverage.reduce((total, row) => total + (row.unknownWeatherDays ?? 0), 0);
  const gap = unknown && lastFilters?.weather === 'good' ? `另有 ${unknown} 城市日缺全市借出量。` : '';
  el('results-caption').textContent = details.length ? `${details.join('　')}。${gap}` : `目前沒有符合條件的資料。${gap}`;
  el('download').disabled = !allData;
}

function selectedFilters() {
  return {
    cities: fields.city.values,
    districts: fields.district.values,
    stations: fields.station.values,
    weather: el('weather').value,
    dayType: el('day-type').value,
    periods: periods.map((period, index) => ({ ...period, label: `期間 ${index + 1}` })),
  };
}

function validatePeriods() {
  for (const [index, period] of periods.entries()) {
    for (const key of ['start', 'end']) {
      const input = document.querySelector(`[data-period-date="${index}:${key}"]`);
      if (!input.checkValidity()) { input.reportValidity(); return false; }
      if (key === 'end' && period.end < period.start) {
        input.setCustomValidity('結束日期須晚於或等於開始日期。');
        input.reportValidity();
        return false;
      }
    }
  }
  return true;
}

async function calculate(filters = selectedFilters(), quiet = false) {
  if (!filters.periods.every(period => period.start && period.end && period.start <= period.end)) {
    if (!quiet) validatePeriods();
    return;
  }
  const generation = ++queryGeneration;
  const caption = el('results-caption');
  if (!quiet) caption.textContent = '正在計算平均值…';
  el('calculate').disabled = true;
  el('download').disabled = true;
  try {
    const result = await query(store, filters);
    if (generation !== queryGeneration) return;
    lastFilters = filters;
    lastResult = result;
    showResults(result);
  } catch (error) {
    if (generation !== queryGeneration) return;
    caption.textContent = `查詢失敗。${error.message || '請稍後重新整理。'}`;
    el('download').disabled = !lastResult?.rows?.some(row => row.values.some(Number.isFinite));
  } finally {
    if (generation === queryGeneration) el('calculate').disabled = false;
  }
}

function sourceMessage() {
  const dates = store.days.map(day => day.date).sort();
  let text = dates.length ? `資料範圍 ${dates[0]} 至 ${dates.at(-1)}，共 ${integer.format(dates.length)} 個日期。` : '目前沒有已發布資料，可上傳表格更新。';
  if (store.updatedAt) {
    const updated = new Date(store.updatedAt);
    if (!Number.isNaN(updated.valueOf())) text += ` 網站資料更新 ${new Intl.DateTimeFormat('zh-TW', { timeZone: 'Asia/Taipei', dateStyle: 'medium', timeStyle: 'short' }).format(updated)}。`;
  }
  if (localData?.days?.length) text += ` 已含此瀏覽器匯入的 ${integer.format(localData.days.length)} 個日期。`;
  return text;
}

async function refresh({ quiet = false } = {}) {
  if (refreshing) return;
  refreshing = true;
  el('refresh').disabled = true;
  if (!quiet) setStatus(el('source-status'), '正在讀取已發布資料…');
  try {
    const previous = store.updatedAt;
    await store.refresh();
    setStatus(el('source-status'), sourceMessage());
    if (!quiet || previous !== store.updatedAt) {
      updateSelects();
      if (periods.every(period => !period.start && !period.end)) { periods = defaultPeriods(); renderPeriods(); }
      await calculate(lastFilters ?? selectedFilters(), quiet);
    }
  } catch (error) {
    if (!quiet) setStatus(el('source-status'), `無法讀取已發布資料。${error.message || ''} ${sourceMessage()}`, true);
  } finally {
    el('refresh').disabled = false;
    refreshing = false;
  }
}

async function applyLocalData() {
  localData = await loadManualData();
  store.setManual(localData ?? { stations: [], days: [] });
  updateSelects();
  setStatus(el('source-status'), sourceMessage());
}

async function upload() {
  if (uploading) return;
  const files = el('file-input').files;
  if (!files.length) { showFileStatus('請先選擇要上傳的表格。', true); el('file-input').focus(); return; }
  uploading = true;
  el('confirm-upload').disabled = true;
  showFileStatus('正在讀取與驗證表格…');
  try {
    const batch = await importFiles(files);
    await saveManualData(batch);
    await applyLocalData();
    const dates = (batch.days ?? []).map(day => day.date).sort();
    if (dates.length && periods.every(period => !period.start || !period.end || period.end < dates[0] || period.start > dates.at(-1))) {
      periods = [{ start: dates[0], end: dates.at(-1) }];
      renderPeriods();
    }
    el('upload-dialog').close();
    el('file-input').value = '';
    await calculate();
  } catch (error) {
    showFileStatus(error.message || '無法匯入表格。', true);
  } finally {
    uploading = false;
    el('confirm-upload').disabled = false;
  }
}

fields.city = makeChoice('city', '縣市', '雙北全部', updateDistricts);
fields.district = makeChoice('district', '行政區', '全部行政區', updateStations);
fields.station = makeChoice('station', '站點', '全部站點');
document.addEventListener('click', event => {
  for (const detail of document.querySelectorAll('.choice[open]')) if (!detail.contains(event.target)) detail.open = false;
});

el('calculate').addEventListener('click', () => { if (validatePeriods()) void calculate(); });
el('add-period').addEventListener('click', () => {
  const fallback = defaultPeriods().at(-1);
  periods.push({ ...fallback });
  renderPeriods();
  document.querySelector(`[data-period-date="${periods.length - 1}:start"]`)?.focus();
});
el('refresh').addEventListener('click', () => { void refresh(); });
el('upload').addEventListener('click', () => { showFileStatus(''); el('upload-dialog').showModal(); });
el('confirm-upload').addEventListener('click', () => { void upload(); });
el('download-template').addEventListener('click', async () => {
  try { await downloadTemplate(); } catch (error) { showFileStatus(error.message || '範例下載失敗。', true); }
});
el('download').addEventListener('click', async () => {
  if (!lastResult) return;
  try { await downloadReport(lastResult, lastFilters); }
  catch (error) { setStatus(el('source-status'), error.message || 'Excel 下載失敗。', true); }
});

async function start() {
  fields.city.setItems(['台北', '新北'].map(basicOption));
  fields.city.setValues(['台北']);
  periods = [{ start: '', end: '' }];
  renderPeriods();
  renderTable([], new Map());
  try { await applyLocalData(); }
  catch (error) { console.warn('無法讀取先前匯入的資料。', error); }
  await refresh();
  if (store.days.length && periods.every(period => !period.start)) {
    periods = defaultPeriods();
    renderPeriods();
    await calculate();
  }
  window.setInterval(() => { if (document.visibilityState === 'visible') void refresh({ quiet: true }); }, 300000);
}

void start();
