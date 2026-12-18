require('dotenv').config();
const express = require('express');
const mysql = require('mysql2/promise');
const crypto = require('crypto');

const app = express();
const port = process.env.PORT || 3000;
const POLL_INTERVAL_MS = 10_000;

const pool = mysql.createPool({
  host: process.env.DB_HOST,
  port: process.env.DB_PORT || 3306,
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  database: process.env.DB_NAME,
  waitForConnections: true,
  connectionLimit: 5,
});

// ---- Bookings from the Rainscope app (live and staging) ----
// APP_FEEDS: comma-separated "label|base URL|key" entries, e.g.
//   staging|http://app-staging:3000|<DASHBOARD_API_KEY of staging>,live|http://app:3000|<key>
// A label containing "staging" marks that feed's bookings as test bookings (orange on the TV).
// CF_ACCESS_CLIENT_ID / CF_ACCESS_CLIENT_SECRET are only needed when a feed goes through Cloudflare
// Access (a public https://... URL) instead of the server's own Docker network.
const BOOKING_POLL_MS = 5_000;
const FRESH_MS = 10 * 60_000; // a booking older than this never pops up
const FEEDS = (process.env.APP_FEEDS || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean)
  .map((s) => {
    const [label, url, key] = s.split('|').map((x) => (x || '').trim());
    return { label, url: (url || '').replace(/\/$/, ''), key, staging: /staging/i.test(label) };
  })
  .filter((f) => f.url && f.key);
const feedState = new Map(); // label -> { seen: Set<id>, bookings: [] }

async function fetchFeed(f) {
  const headers = { 'X-API-Key': f.key };
  if (process.env.CF_ACCESS_CLIENT_ID) {
    headers['CF-Access-Client-Id'] = process.env.CF_ACCESS_CLIENT_ID;
    headers['CF-Access-Client-Secret'] = process.env.CF_ACCESS_CLIENT_SECRET || '';
  }
  const res = await fetch(`${f.url}/api/dashboard/bookings?hours=168`, { headers, signal: AbortSignal.timeout(8000) });
  if (!res.ok) throw new Error(`${f.label} feed: HTTP ${res.status}`);
  const body = await res.json();
  return (body.bookings || []).map((b) => ({ ...b, staging: f.staging || !!b.staging, feed: f.label }));
}

function appBookings() {
  return [...feedState.values()].flatMap((s) => s.bookings);
}

// App bookings that go out in the next 7 days join the Going Out list.
function appGoingOut() {
  const now = new Date();
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const end = new Date(start.getTime() + 8 * 86400_000);
  return appBookings()
    .filter((b) => ['confirmed', 'ready'].includes(b.status) && b.pickupAt && new Date(b.pickupAt) >= start && new Date(b.pickupAt) < end)
    .map((b) => ({
      projects_id: `app-${b.id}`,
      projects_name: `${b.client} · ${b.number}`,
      projectsStatuses_name: b.status === 'ready' ? 'Ready' : 'Confirmed',
      projects_dates_use_start: b.pickupAt,
      projects_dates_use_end: b.returnAt,
      staging: b.staging,
      fresh: Date.now() - Date.parse(b.firstAt) < 15 * 60_000,
    }));
}

const BASE_COLUMNS = `
  p.projects_id,
  p.projects_name,
  s.projectsStatuses_name,
  p.projects_dates_use_start,
  p.projects_dates_use_end
`;

const BASE_JOIN = `
  FROM projects p
  LEFT JOIN projectsStatuses s ON s.projectsStatuses_id = p.projectsStatuses_id
`;

const EXCLUDE_MISSING_ITEMS = `AND (s.projectsStatuses_name IS NULL OR s.projectsStatuses_name <> 'Missing Items')`;
const EXCLUDE_RETURNED = `AND (s.projectsStatuses_name IS NULL OR s.projectsStatuses_name <> 'Returned')`;
const EXCLUDE_CHECKED_OUT = `AND (s.projectsStatuses_name IS NULL OR LOWER(s.projectsStatuses_name) <> 'checked out')`;

const QUERIES = {
  goingOut: `
    SELECT ${BASE_COLUMNS}
    ${BASE_JOIN}
    WHERE p.projects_deleted = 0
      AND p.projects_archived = 0
      AND p.projects_dates_use_start BETWEEN CURDATE() AND CURDATE() + INTERVAL 7 DAY
      ${EXCLUDE_MISSING_ITEMS}
      ${EXCLUDE_RETURNED}
      ${EXCLUDE_CHECKED_OUT}
    ORDER BY p.projects_dates_use_start ASC
  `,
  currentlyOut: `
    SELECT ${BASE_COLUMNS}
    ${BASE_JOIN}
    WHERE p.projects_deleted = 0
      AND p.projects_archived = 0
      AND p.projects_dates_use_start <= CURDATE()
      AND p.projects_dates_use_end > CURDATE() + INTERVAL 1 DAY
      AND LOWER(s.projectsStatuses_name) = 'checked out'
      ${EXCLUDE_MISSING_ITEMS}
      ${EXCLUDE_RETURNED}
    ORDER BY p.projects_dates_use_end ASC
  `,
  comingBack: `
    SELECT ${BASE_COLUMNS}
    ${BASE_JOIN}
    WHERE p.projects_deleted = 0
      AND p.projects_archived = 0
      AND p.projects_dates_use_end BETWEEN CURDATE() AND CURDATE() + INTERVAL 1 DAY
      ${EXCLUDE_MISSING_ITEMS}
    ORDER BY p.projects_dates_use_end ASC
  `,
  missingItems: `
    SELECT ${BASE_COLUMNS}
    ${BASE_JOIN}
    WHERE p.projects_deleted = 0
      AND p.projects_archived = 0
      AND s.projectsStatuses_name = 'Missing Items'
    ORDER BY p.projects_dates_use_end DESC
  `,
};

async function fetchOrders() {
  // No AdamRMS settings (e.g. a test run): show only the app's bookings.
  if (!process.env.DB_HOST) return { goingOut: [], currentlyOut: [], comingBack: [], missingItems: [] };
  const [[goingOut], [currentlyOut], [comingBack], [missingItems]] = await Promise.all([
    pool.query(QUERIES.goingOut),
    pool.query(QUERIES.currentlyOut),
    pool.query(QUERIES.comingBack),
    pool.query(QUERIES.missingItems),
  ]);
  return { goingOut, currentlyOut, comingBack, missingItems };
}

function hashOrders(data) {
  return crypto.createHash('sha1').update(JSON.stringify(data)).digest('hex');
}

function formatDate(value) {
  if (!value) return '—';
  const d = new Date(value);
  return d.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
}

const STATUS_VARIANTS = {
  booked: 'blue',
  confirmed: 'confirmed',
  'checked out': 'green',
  returned: 'tan',
  cancelled: 'white',
  'lead lost': 'white',
  'missing items': 'red',
};

function statusVariant(name) {
  const key = String(name ?? '').trim().toLowerCase();
  return STATUS_VARIANTS[key] || 'neutral';
}

function renderStatusPill(name) {
  if (!name) return '—';
  return `<span class="badge badge-status badge-status-${statusVariant(name)}">${escapeHtml(name)}</span>`;
}

function renderRows(orders, dateField, dateLabel) {
  if (orders.length === 0) {
    return '<div class="order-row order-row-empty">No orders in this window</div>';
  }
  return orders
    .map(
      (o) => `
    <div class="order-row${o.staging ? ' order-row-staging' : ''}${o.fresh ? ' order-row-app-new' : ''}">
      <div class="order-name">${escapeHtml(o.projects_name)}${o.staging ? '<span class="badge badge-staging">STAGING</span>' : ''}</div>
      <div class="order-meta">
        ${renderStatusPill(o.projectsStatuses_name)}
        <span class="order-date"><span class="order-date-label">${dateLabel}</span>${formatDate(o[dateField])}</span>
      </div>
    </div>`
    )
    .join('');
}

function escapeHtml(str) {
  return String(str ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[c]));
}

function renderSection({ title, subtitle, icon, orders, dateField, dateLabel, alert }) {
  return `
  <section class="glass-panel section-panel">
    <div class="section-header">
      <div class="section-icon${alert ? ' section-icon-alert' : ''}">${icon}</div>
      <div>
        <h2>${title}</h2>
        <p class="section-subtitle">${subtitle}</p>
      </div>
      <span class="badge badge-count${alert ? ' badge-count-alert' : ''}">${orders.length}</span>
    </div>
    <div class="order-list-wrap">
      <div class="order-list">
        ${renderRows(orders, dateField, dateLabel)}
      </div>
    </div>
  </section>`;
}

app.get('/', async (req, res) => {
  try {
    const orders = await fetchOrders();
    const { currentlyOut, comingBack, missingItems } = orders;
    const goingOut = [...orders.goingOut, ...appGoingOut()].sort(
      (a, b) => new Date(a.projects_dates_use_start) - new Date(b.projects_dates_use_start)
    );

    const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Rentals Dashboard</title>
  <link rel="stylesheet" href="/style.css" />
  <link rel="stylesheet" href="/alert.css" />
</head>
<body class="theme-rentals">
  <div class="page">
    <header class="page-header">
      <div class="page-title">
        <h1>Rentals Dashboard</h1>
        <p class="page-subtitle">Live order logistics — read-only view of <code>projects</code></p>
      </div>
      <div class="clock" aria-live="off">
        <div class="clock-time" id="clock-time"></div>
        <div class="clock-date" id="clock-date"></div>
      </div>
    </header>
    <main class="board">
      ${renderSection({
        title: 'Going Out',
        subtitle: 'Shipping within the next 7 days',
        icon: '↗',
        orders: goingOut,
        dateField: 'projects_dates_use_start',
        dateLabel: 'Goes Out',
      })}
      ${renderSection({
        title: 'Currently Out',
        subtitle: 'Active rentals right now',
        icon: '●',
        orders: currentlyOut,
        dateField: 'projects_dates_use_end',
        dateLabel: 'Returns',
      })}
      ${renderSection({
        title: 'Coming Back',
        subtitle: 'Returning today or tomorrow',
        icon: '↙',
        orders: comingBack,
        dateField: 'projects_dates_use_end',
        dateLabel: 'Returns',
      })}
      ${renderSection({
        title: 'Missing Items',
        subtitle: 'Flagged after return, needs resolution',
        icon: '⚠',
        orders: missingItems,
        dateField: 'projects_dates_use_end',
        dateLabel: 'Returned',
        alert: true,
      })}
    </main>
    <footer class="page-footer">
      <span class="live-indicator"><span class="live-dot"></span>Live</span>
      <span>Refreshed ${new Date().toLocaleString('en-US')}</span>
    </footer>
  </div>
  <script src="/alert.js"></script>
  <script>
    const events = new EventSource('/events');
    // Data changed: reload, but never in the middle of a booking alert (alert.js defers it).
    events.onmessage = () => (window.requestReload ? window.requestReload() : location.reload());
    events.addEventListener('booking', (e) => window.showBookingAlert && window.showBookingAlert(JSON.parse(e.data)));

    (function liveClock() {
      const timeEl = document.getElementById('clock-time');
      const dateEl = document.getElementById('clock-date');
      const timeFmt = new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit' });
      const dateFmt = new Intl.DateTimeFormat('en-US', { weekday: 'long', month: 'long', day: 'numeric' });

      function tick() {
        const now = new Date();
        timeEl.textContent = timeFmt.format(now);
        dateEl.textContent = dateFmt.format(now);
        // Re-align to the top of each second so the minute flips on time.
        setTimeout(tick, 1000 - now.getMilliseconds());
      }
      tick();
    })();

    (function autoScrollPanels() {
      // Driven by a CSS transform animation, not JS-stepped scrollTop:
      // requestAnimationFrame (and therefore any rAF-driven scrollTop loop)
      // gets throttled by the browser for windows without OS focus, which
      // describes a kiosk window sitting on a monitor nobody's actively
      // using. A CSS animation keeps running on the compositor regardless
      // of window focus.
      // Speed is in rem so it scales with the type: 26px/s at the 24px
      // root size of a 1920x1080 screen, faster on a bigger (e.g. native
      // 4K portrait) display where rows are proportionally taller.
      const SPEED_REM_PER_SEC = 26 / 24;
      const END_PAUSE_MS = 2600;

      let styleEl = document.getElementById('auto-scroll-style');
      if (!styleEl) {
        styleEl = document.createElement('style');
        styleEl.id = 'auto-scroll-style';
        document.head.appendChild(styleEl);
      }

      function setup() {
        const rules = [];
        const remPx = parseFloat(getComputedStyle(document.documentElement).fontSize);
        const speedPxPerSec = SPEED_REM_PER_SEC * remPx;

        document.querySelectorAll('.order-list-wrap').forEach((wrap, i) => {
          const inner = wrap.querySelector('.order-list');
          if (!inner) return;

          // Reset before measuring so a stale transform/animation from a
          // previous layout doesn't skew scrollHeight or cause a visual
          // jump when the animation below restarts.
          inner.style.animation = 'none';
          inner.style.transform = 'translateY(0)';

          const distance = inner.scrollHeight - wrap.clientHeight;
          if (distance <= 4) return;

          const travelMs = (distance / speedPxPerSec) * 1000;
          const totalMs = travelMs + END_PAUSE_MS * 2;
          const pauseEndPct = (END_PAUSE_MS / totalMs) * 100;
          const moveEndPct = ((END_PAUSE_MS + travelMs) / totalMs) * 100;
          const name = 'auto-scroll-' + i;

          rules.push(
            '@keyframes ' + name + ' {' +
            '0% { transform: translateY(0); }' +
            pauseEndPct + '% { transform: translateY(0); }' +
            moveEndPct + '% { transform: translateY(-' + distance + 'px); }' +
            '100% { transform: translateY(-' + distance + 'px); }' +
            '}'
          );

          inner.style.animation = name + ' ' + totalMs + 'ms linear infinite alternate';
        });

        styleEl.textContent = rules.join('\\n');
      }

      setup();

      // Re-measure on resize (window moved to a different/differently
      // sized screen, or the font's vmin-based scale changed) so the
      // animation's travel distance never goes stale.
      let resizeTimer;
      window.addEventListener('resize', () => {
        clearTimeout(resizeTimer);
        resizeTimer = setTimeout(setup, 300);
      });
    })();
  </script>
</body>
</html>`;

    res.send(html);
  } catch (err) {
    console.error(err);
    res.status(500).send(`<pre>Failed to load dashboard: ${escapeHtml(err.message)}</pre>`);
  }
});

app.get('/events', (req, res) => {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
  });
  res.write('\n');
  sseClients.add(res);
  req.on('close', () => sseClients.delete(res));
});

app.use(express.static('public'));

const sseClients = new Set();
let lastOrdersHash = null;

async function pollForChanges() {
  try {
    const hash = hashOrders(await fetchOrders());
    if (lastOrdersHash !== null && hash !== lastOrdersHash) {
      for (const client of sseClients) client.write('data: refresh\n\n');
    }
    lastOrdersHash = hash;
  } catch (err) {
    console.error('Poll for changes failed:', err.message);
  }
}

function broadcast(event, data) {
  for (const client of sseClients) client.write(`${event ? `event: ${event}\n` : ''}data: ${data}\n\n`);
}

let lastFeedHash = null;
async function pollBookings() {
  for (const f of FEEDS) {
    try {
      const bookings = await fetchFeed(f);
      const state = feedState.get(f.label);
      if (!state) {
        // First look after start-up: remember what's there, alert on nothing.
        feedState.set(f.label, { seen: new Set(bookings.map((b) => b.id)), bookings });
        continue;
      }
      for (const b of bookings) {
        if (state.seen.has(b.id)) continue;
        state.seen.add(b.id);
        if (['cancelled'].includes(b.status)) continue;
        // Only fresh bookings get the pop-up. After the feed was down (Dec 18), the first good read
        // played every booking missed in the meantime, one after another: skip those quietly.
        if (Date.now() - Date.parse(b.firstAt) > FRESH_MS) continue;
        console.log(`New ${f.staging ? 'staging ' : ''}booking ${b.number} ${b.client}`);
        broadcast('booking', JSON.stringify(b));
      }
      state.bookings = bookings;
    } catch (err) {
      console.error('Booking feed failed:', err.message);
    }
  }
  const hash = hashOrders(appGoingOut().map(({ fresh, ...o }) => o));
  if (lastFeedHash !== null && hash !== lastFeedHash) broadcast(null, 'refresh');
  lastFeedHash = hash;
}

// Fires a sample alert on the TV, to check the sound and animation:
//   curl -X POST "http://<dashboard>:3000/test-alert?kind=staging"   (kind=live for the blue one)
app.post('/test-alert', (req, res) => {
  const staging = req.query.kind !== 'live';
  const pick = new Date(Date.now() + 86400_000);
  const back = new Date(Date.now() + 4 * 86400_000);
  broadcast('booking', JSON.stringify({
    id: `test-${Date.now()}`, number: staging ? 'J27-TEST' : 'J27-0214', client: staging ? 'Test booking' : 'Harbour Light Films',
    status: 'confirmed', pickupAt: pick.toISOString(), returnAt: back.toISOString(),
    gear: [{ name: 'Sony FX6 kit', qty: 1 }, { name: 'Aputure 600d', qty: 2 }, { name: 'Sachtler tripod', qty: 1 }],
    total: '$1,284.15', staging,
  }));
  res.json({ ok: true, screens: sseClients.size, staging });
});

if (FEEDS.length) {
  setInterval(pollBookings, BOOKING_POLL_MS);
  pollBookings();
}
setInterval(pollForChanges, POLL_INTERVAL_MS);
pollForChanges();

app.listen(port, () => {
  console.log(`Rentals dashboard running at http://localhost:${port}`);
});
