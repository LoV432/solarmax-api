const LIVE_MS = 10_000;
const GRAPH_MS = 150_000;
const STALE_MS = 60_000;
const IDLE_WATTS = 10;

const POWER = [
  { key: 'pv', label: 'Solar Power', color: '#e0252f' },
  { key: 'grid', label: 'Grid', color: '#0fa3a3' },
  { key: 'load', label: 'Load', color: '#722ed1' },
  { key: 'gen', label: 'GEN', color: '#d46b08' },
  { key: 'battery', label: 'Battery', color: '#3b8eea' },
  { key: 'soc', label: 'SOC', color: '#7fa80a' },
];
const ENERGY = [
  { key: 'production', label: 'Production', color: '#e0252f' },
  { key: 'consumption', label: 'Consumption', color: '#4a3fae' },
  { key: 'toGrid', label: 'To Grid', color: '#12a67c' },
  { key: 'fromGrid', label: 'From Grid', color: '#6b3a63' },
  { key: 'gen', label: 'GEN', color: '#d46b08' },
];
const MODES = {
  0: ['Starting', ''],
  1: ['Standby', ''],
  3: ['Normal', 'good'],
  4: ['Off-grid', 'bad'],
  5: ['Fault', 'bad'],
  9: ['Shut down', 'bad'],
};

const $ = (id) => document.getElementById(id);
const kilowatts = (watts) => `${(Math.abs(watts) / 1000).toFixed(3)} kW`;

async function getJson(url) {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`${url}: ${response.status}`);
  }
  return response.json();
}

// ---------------------------------------------------------------- energy flow
const NODES = {
  solar: { x: 35, y: 26, name: 'Solar' },
  inverter: { x: 170, y: 26, name: '' },
  grid: { x: 415, y: 26, name: 'Grid' },
  battery: { x: 170, y: 176, name: 'Battery' },
  backup: { x: 255, y: 176, name: 'Backup' },
  home: { x: 340, y: 176, name: 'Home' },
  gen: { x: 35, y: 176, name: 'GEN port' },
};
const WIRES = {
  // Shared by the grid, backup and home
  'bus-left': 'M195 26H255',
  'bus-right': 'M255 26H340',
  solar: 'M60 26H145',
  battery: 'M170 50V151',
  gen: 'M150 46L53 157',
  backup: 'M255 26V151',
  home: 'M340 26V151',
  grid: 'M390 26H340',
};

function drawFlow() {
  const wires = Object.entries(WIRES).map(
    ([key, path]) => `
      <path id="wire-${key}" class="wire" d="${path}" />
      ${key.startsWith('bus') ? '' : `<circle id="dot-${key}" class="dot" r="4.5" visibility="hidden">
        <animateMotion dur="2.5s" repeatCount="indefinite" calcMode="linear"
          keyTimes="0;1" keyPoints="0;1"><mpath href="#wire-${key}" /></animateMotion>
      </circle>`}`
  );
  const nodes = Object.entries(NODES).map(
    ([key, { x, y, name }]) => `
      <g id="node-${key}" class="node" transform="translate(${x} ${y})">
        <circle r="24" /><use href="#icon-${key}" />
        <text class="name" y="38">${name}</text>
        <text class="value" y="54"></text>
        ${key === 'battery' ? '<text class="soc" y="70"></text>' : ''}
      </g>`
  );
  $('flow').insertAdjacentHTML('beforeend', wires.join('') + nodes.join(''));
}

function setFlow(key, watts, isReversed = false) {
  const isOn = Math.abs(watts) >= IDLE_WATTS;
  $(`node-${key}`).classList.toggle('on', isOn);
  $(`node-${key}`).querySelector('.value').textContent = kilowatts(watts);
  $(`wire-${key}`).classList.toggle('on', isOn);
  const dot = $(`dot-${key}`);
  dot.setAttribute('visibility', isOn ? 'visible' : 'hidden');
  const direction = isReversed ? '1;0' : '0;1';
  const motion = dot.querySelector('animateMotion');
  if (motion.getAttribute('keyPoints') !== direction) {
    motion.setAttribute('keyPoints', direction);
  }
}

let latest = null;

function showStatus() {
  const isStale = !latest || Date.now() - latest.time > STALE_MS;
  const [text, type] = isStale
    ? ['No data', 'bad']
    : (MODES[latest.mode] ?? [`Mode ${latest.mode}`, '']);
  $('status').textContent = text;
  $('status').className = `tag ${type}`;
  $('updated').textContent = latest
    ? `Last update ${new Date(latest.time).toLocaleTimeString('en-GB', { timeZone: timezone })}`
    : '';
}

function showLive({ power, pv, grid, backup, battery, temperature }) {
  setFlow('solar', power.pv);
  setFlow('grid', power.grid, power.grid < 0);
  setFlow('battery', power.battery, power.battery > 0);
  setFlow('backup', power.backup);
  setFlow('home', power.home);
  setFlow('gen', power.gen);
  const isAnyOn = (...watts) => watts.some((w) => Math.abs(w) >= IDLE_WATTS);
  $('wire-bus-left').classList.toggle(
    'on',
    isAnyOn(power.grid, power.backup, power.home)
  );
  $('wire-bus-right').classList.toggle('on', isAnyOn(power.grid, power.home));
  $('node-inverter').classList.add('on');
  $('node-battery').querySelector('.soc').textContent = `SOC: ${battery.soc}%`;

  const details = [
    ...pv.map(({ voltage, current }, i) => [
      `Solar string ${i + 1}`,
      `${voltage} V · ${current} A`,
    ]),
    ['Grid', `${grid.voltage} V · ${grid.frequency} Hz`],
    ['Backup output', `${backup.voltage} V · ${backup.current} A`],
    ['Battery', `${battery.voltage} V · ${battery.current} A`],
    ['Temperature', `Inverter ${temperature}° · Battery ${battery.temperature}°`],
  ];
  $('details').innerHTML = details
    .map(([name, value]) => `<div><dt>${name}</dt><dd>${value}</dd></div>`)
    .join('');
}

// --------------------------------------------------------------------- graphs
function formatClock(seconds) {
  const minutes = Math.round(seconds / 60);
  const pad = (number) => String(number).padStart(2, '0');
  return `${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}`;
}

// Legend with the value of every series. Clicking a series hides it.
class Legend {
  constructor(element, series, onToggle) {
    element.className = 'legend';
    element.innerHTML =
      '<time></time>' +
      series
        .map(
          ({ label, color }) => `<button aria-pressed="true">
            <i style="background:${color}"></i>${label}<b></b></button>`
        )
        .join('');
    this.time = element.querySelector('time');
    this.buttons = [...element.querySelectorAll('button')];
    this.buttons.forEach((button, i) => {
      button.onclick = () => {
        const show = button.getAttribute('aria-pressed') === 'false';
        button.setAttribute('aria-pressed', show);
        onToggle(i, show);
      };
    });
  }

  isShown(i) {
    return this.buttons[i].getAttribute('aria-pressed') === 'true';
  }

  show(time, values) {
    this.time.textContent = time;
    this.buttons.forEach((button, i) => {
      button.querySelector('b').textContent = values[i] ?? '–';
    });
  }
}

function addGraph(element) {
  element.innerHTML =
    '<div></div><div class="plot"><div class="empty">Loading</div></div>';
  const [legend, plot] = element.children;
  return { legend, plot, message: plot.firstChild };
}

class PowerChart {
  constructor(element) {
    const { legend, plot, message } = addGraph(element);
    this.message = message;
    this.columns = [[], ...POWER.map(() => [])];
    this.isBelowZero = false;
    this.legend = new Legend(legend, POWER, (i, show) =>
      this.plot.setSeries(i + 1, { show })
    );

    const size = () => ({
      width: plot.clientWidth,
      height: plot.clientWidth < 600 ? 300 : 420,
    });
    const axis = { stroke: '#6b6b6b', ticks: { show: false } };
    this.plot = new uPlot(
      {
        ...size(),
        legend: { show: false },
        cursor: { y: false, drag: { x: false, y: false } },
        scales: {
          x: { time: false, range: () => [0, 24 * 3600] },
          // 0 W and 0% are on the same line
          W: {
            range: (_, min, max) => {
              const peak = Math.max(Math.abs(min ?? 0), Math.abs(max ?? 0), 100);
              const step = 10 ** Math.floor(Math.log10(peak));
              const top = [1, 1.5, 2, 3, 4, 6, 8, 10].find((n) => n * step >= peak) * step;
              return [this.isBelowZero ? -top : 0, top];
            },
          },
          '%': { range: () => [this.isBelowZero ? -100 : 0, 100] },
        },
        axes: [
          {
            ...axis,
            grid: { show: false },
            space: 45,
            incrs: [1, 2, 3, 4, 6, 12].map((hours) => hours * 3600),
            values: (_, times) => times.map(formatClock),
          },
          {
            ...axis,
            scale: 'W',
            grid: { stroke: '#e4e4e4', width: 1, dash: [6, 6] },
            size: 52,
            values: (_, values) => values.map((value) => `${value / 1000} kW`),
          },
          {
            ...axis,
            scale: '%',
            side: 1,
            grid: { show: false },
            size: 46,
            values: (_, values) => values.map((value) => (value < 0 ? '' : `${value}%`)),
          },
        ],
        series: [
          {},
          ...POWER.map(({ key, label, color }) => ({
            label,
            stroke: color,
            width: 2,
            points: { show: false },
            paths: uPlot.paths.spline(),
            scale: key === 'soc' ? '%' : 'W',
          })),
        ],
        hooks: { setCursor: [() => this.showValues()] },
      },
      this.columns,
      plot
    );
    new ResizeObserver(() => this.plot.setSize(size())).observe(plot);
  }

  draw(rows) {
    this.columns = [
      rows.map(({ time }) => time),
      ...POWER.map(({ key }) => rows.map((row) => row[key])),
    ];
    this.isBelowZero = rows.some(({ grid, battery }) =>
      Math.min(grid, battery) < -IDLE_WATTS
    );
    this.message.textContent = rows.length ? '' : 'No data for this day yet';
    this.plot.setData(this.columns);
    this.showValues();
  }

  // Values under the cursor, or the newest ones
  showValues() {
    const [times, ...values] = this.columns;
    const index = this.plot?.cursor.idx ?? times.length - 1;
    const time = times[index];
    this.legend.show(
      time === undefined ? '' : formatClock(time),
      values.map(
        (column, i) =>
          column[index] !== undefined &&
          Math.round(column[index]).toLocaleString('en') +
            (POWER[i].key === 'soc' ? '%' : ' W')
      )
    );
  }
}

class EnergyChart {
  constructor(element) {
    const { legend, plot, message } = addGraph(element);
    this.message = message;
    this.rows = [];
    this.legend = new Legend(legend, ENERGY, () => this.drawBars());
    this.bars = document.createElement('div');
    this.bars.className = 'bars';
    plot.append(this.bars);
    this.bars.onpointerover = ({ target }) => {
      const group = target.closest('.group');
      this.showValues(group && this.rows[group.dataset.index]);
    };
    this.bars.onpointerleave = () => this.showValues();
  }

  draw(rows, formatPeriod) {
    this.rows = rows;
    this.formatPeriod = formatPeriod;
    const isEmpty = rows.every((row) => ENERGY.every(({ key }) => !row[key]));
    this.message.textContent = isEmpty ? 'No data for this period yet' : '';
    this.drawBars();
    this.showValues();
  }

  drawBars() {
    // A series without any energy would only take up space
    const series = ENERGY.filter(
      ({ key }, i) => this.legend.isShown(i) && this.rows.some((row) => row[key])
    );
    const peak = Math.max(
      1,
      ...this.rows.flatMap((row) => series.map(({ key }) => row[key]))
    );
    const step = [1, 2, 5, 10, 20, 50, 100, 200, 500, 1000].find((n) => n * 5 >= peak) ?? peak / 5;
    const top = Math.ceil(peak / step) * step;
    const lines = [];
    for (let value = 0; value <= top; value += step) {
      lines.push(
        `<div class="line" style="bottom:${(value / top) * 100}%"><span>${value}</span></div>`
      );
    }
    const groups = this.rows.map(
      (row, index) => `<div class="group" data-index="${index}">
        ${series
          .map(
            ({ key, color }) =>
              `<div style="height:${(row[key] / top) * 100}%;background:${color}"></div>`
          )
          .join('')}
        <span>${row.period}</span></div>`
    );
    this.bars.classList.toggle('many', this.rows.length > 12);
    this.bars.innerHTML = `<div class="lines">${lines.join('')}</div>${groups.join('')}`;
  }

  // The period under the cursor, or everything added up
  showValues(row) {
    const sum = (key) => this.rows.reduce((total, row) => total + row[key], 0);
    this.legend.show(
      row ? this.formatPeriod(row.period) : 'Total',
      ENERGY.map(({ key }) => `${row ? row[key] : sum(key)} kWh`)
    );
  }
}

// ----------------------------------------------------------------------- page
let timezone;
let today;
let day; // Null follows today
let period; // "2026-12" or "2026"

const addDays = (name, days) => {
  const date = new Date(`${name}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
};
const addPeriods = (name, amount) => {
  if (name.length === 4) {
    return String(Number(name) + amount);
  }
  const date = new Date(`${name}-01T00:00:00Z`);
  date.setUTCMonth(date.getUTCMonth() + amount);
  return date.toISOString().slice(0, 7);
};
const monthName = (name, month) =>
  new Date(`${name}-01T00:00:00Z`).toLocaleDateString('en', {
    timeZone: 'UTC',
    month,
    year: 'numeric',
  });

// Draws a graph unless another one was opened while it was loading.
function loader(chart, draw) {
  let wanted;
  return async (date) => {
    if (wanted !== date) {
      chart.message.textContent = 'Loading';
    }
    wanted = date;
    try {
      const rows = await getJson(`api/graph?date=${date}`);
      if (wanted === date) {
        draw(rows, date);
      }
    } catch (error) {
      console.error(error);
      if (wanted === date) {
        draw([], date);
        chart.message.textContent = 'Could not load this from the website';
      }
    }
  };
}

drawFlow();
const powerChart = new PowerChart($('power'));
const energyChart = new EnergyChart($('energy'));
const loadPower = loader(powerChart, (rows) => powerChart.draw(rows));
const loadEnergy = loader(energyChart, (rows, date) =>
  energyChart.draw(rows, (number) =>
    date.length === 4
      ? monthName(`${date}-${String(number).padStart(2, '0')}`, 'short')
      : `${number} ${monthName(date, 'short')}`
  )
);

function openDay(name) {
  day = name >= today ? null : name;
  $('day').value = day ?? today;
  $('day').max = today;
  $('next-day').disabled = !day;
  return loadPower(day ?? today);
}

function openPeriod(name) {
  period = name;
  const isYear = name.length === 4;
  $('period').textContent = isYear ? name : monthName(name, 'long');
  $('by-year').setAttribute('aria-pressed', isYear);
  $('by-month').setAttribute('aria-pressed', !isYear);
  $('next-period').disabled = name >= today.slice(0, name.length);
  return loadEnergy(name);
}

async function refreshGraphs() {
  ({ day: today, timezone } = await getJson('api/today'));
  await Promise.all([
    openDay(day ?? today),
    openPeriod(period ?? today.slice(0, 7)),
  ]);
}

async function refreshLive() {
  const reading = await getJson('api/live');
  if (reading) {
    latest = reading;
    showLive(reading);
  }
}

// Runs again a while after it finished, but only while the page is visible.
function repeat(action, ms) {
  let timer;
  let isRunning = false;
  const run = async () => {
    clearTimeout(timer);
    if (document.hidden || isRunning) {
      return;
    }
    isRunning = true;
    await action().catch(console.error);
    isRunning = false;
    timer = setTimeout(run, ms);
  };
  document.addEventListener('visibilitychange', run);
  run();
}

repeat(refreshGraphs, GRAPH_MS);
repeat(async () => {
  await refreshLive().finally(showStatus);
}, LIVE_MS);

$('previous-day').onclick = () => openDay(addDays(day ?? today, -1));
$('next-day').onclick = () => openDay(addDays(day, 1));
$('day').onchange = ({ target }) => target.value && openDay(target.value);
$('previous-period').onclick = () => openPeriod(addPeriods(period, -1));
$('next-period').onclick = () => openPeriod(addPeriods(period, 1));
$('by-year').onclick = () => openPeriod(period.slice(0, 4));
$('by-month').onclick = () =>
  openPeriod(
    period.length === 7
      ? period
      : period === today.slice(0, 4)
        ? today.slice(0, 7)
        : `${period}-12`
  );
