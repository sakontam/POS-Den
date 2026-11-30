// POS server: serves the page (public/) and saves bills into a SQLite file.
const express = require('express');
const Database = require('better-sqlite3');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 3000;
const PIN = process.env.POS_PIN || '';                       // shared password for /api (empty = open)
const DB_FILE = process.env.DB_FILE || path.join(__dirname, 'data', 'pos.db');

fs.mkdirSync(path.dirname(DB_FILE), { recursive: true });
const db = new Database(DB_FILE);
db.pragma('journal_mode = WAL');
db.exec(`
  CREATE TABLE IF NOT EXISTS orders (
    id         TEXT PRIMARY KEY,      -- id made by the phone, so a re-sent bill is never saved twice
    created_at TEXT NOT NULL,         -- ISO time
    day        TEXT NOT NULL,         -- YYYY-MM-DD (Thailand time)
    total      REAL NOT NULL,
    pay        TEXT NOT NULL,         -- 'cash' or 'scan'
    received   REAL,                  -- cash only
    change_amt REAL                   -- cash only
  );
  CREATE TABLE IF NOT EXISTS order_items (
    order_id   TEXT NOT NULL REFERENCES orders(id),
    name       TEXT NOT NULL,         -- name and price at the time of sale
    price      REAL NOT NULL,
    qty        REAL NOT NULL,
    line_total REAL NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_orders_day ON orders(day);
  CREATE INDEX IF NOT EXISTS idx_items_order ON order_items(order_id);
`);

const r2 = n => Math.round(n * 100) / 100;
const bkkDay = d => d.toLocaleDateString('sv-SE', { timeZone: 'Asia/Bangkok' });

// The server works out the total itself and never trusts the phone's total.
function parseOrder(b) {
  if (!b || typeof b !== 'object') return 'ข้อมูลไม่ถูกต้อง';
  if (typeof b.id !== 'string' || b.id.length < 8 || b.id.length > 64) return 'ไม่มีรหัสบิล';
  if (b.pay !== 'cash' && b.pay !== 'scan') return 'วิธีจ่ายไม่ถูกต้อง';
  if (!Array.isArray(b.items) || b.items.length < 1 || b.items.length > 100) return 'ไม่มีรายการสินค้า';
  let total = 0;
  const items = [];
  for (const it of b.items) {
    if (!it || typeof it !== 'object') return 'รายการสินค้าไม่ถูกต้อง';
    const name = typeof it.name === 'string' ? it.name.trim() : '';
    const price = Number(it.price), qty = Number(it.qty);
    if (!name || name.length > 60) return 'ชื่อสินค้าไม่ถูกต้อง';
    if (!(price > 0 && price <= 100000)) return 'ราคาไม่ถูกต้อง: ' + name;
    if (!(qty > 0 && qty <= 9999)) return 'จำนวนไม่ถูกต้อง: ' + name;
    const line = r2(price * qty);
    total = r2(total + line);
    items.push({ name, price: r2(price), qty: r2(qty), line });
  }
  let received = null, change = null;
  if (b.pay === 'cash') {
    received = Number(b.received);
    if (!Number.isFinite(received) || received < total) return 'เงินที่รับมาไม่พอ';
    received = r2(received);
    change = r2(received - total);
  }
  let at = new Date(b.at);
  const now = new Date();
  if (isNaN(at) || at.getTime() > now.getTime() + 5 * 60000) at = now;   // bad or future time -> use now
  return { id: b.id, at, total, pay: b.pay, received, change, items };
}

const insOrder = db.prepare('INSERT OR IGNORE INTO orders (id, created_at, day, total, pay, received, change_amt) VALUES (?,?,?,?,?,?,?)');
const insItem = db.prepare('INSERT INTO order_items (order_id, name, price, qty, line_total) VALUES (?,?,?,?,?)');
const saveOrder = db.transaction(o => {
  const r = insOrder.run(o.id, o.at.toISOString(), bkkDay(o.at), o.total, o.pay, o.received, o.change);
  if (r.changes === 0) return false;                                      // already saved
  for (const i of o.items) insItem.run(o.id, i.name, i.price, i.qty, i.line);
  return true;
});

const app = express();
app.use(express.json({ limit: '100kb' }));

app.use('/api', (req, res, next) => {
  if (PIN && (req.get('x-pin') || req.query.pin) !== PIN) return res.status(401).json({ ok: false, error: 'รหัสผ่านไม่ถูกต้อง' });
  next();
});

app.post('/api/orders', (req, res) => {
  const o = parseOrder(req.body);
  if (typeof o === 'string') return res.status(400).json({ ok: false, error: o });
  const saved = saveOrder(o);
  res.status(saved ? 201 : 200).json({ ok: true, duplicate: !saved, total: o.total });
});

// Sales of one day: /api/summary  or  /api/summary?date=2026-12-01
app.get('/api/summary', (req, res) => {
  const day = /^\d{4}-\d{2}-\d{2}$/.test(req.query.date || '') ? req.query.date : bkkDay(new Date());
  const t = db.prepare(`
    SELECT COUNT(*) AS bills,
           ROUND(COALESCE(SUM(total), 0), 2) AS total,
           ROUND(COALESCE(SUM(CASE WHEN pay = 'cash' THEN total END), 0), 2) AS cash,
           ROUND(COALESCE(SUM(CASE WHEN pay = 'scan' THEN total END), 0), 2) AS scan
    FROM orders WHERE day = ?`).get(day);
  const items = db.prepare(`
    SELECT name, ROUND(SUM(qty), 2) AS qty, ROUND(SUM(line_total), 2) AS amount
    FROM order_items WHERE order_id IN (SELECT id FROM orders WHERE day = ?)
    GROUP BY name ORDER BY amount DESC`).all(day);
  res.json({ day, ...t, items });
});

app.use(express.static(path.join(__dirname, 'public')));
app.use((err, req, res, next) => res.status(400).json({ ok: false, error: 'ข้อมูลไม่ถูกต้อง' }));

app.listen(PORT, () => console.log('POS running on port ' + PORT + (PIN ? '' : '  (no POS_PIN set: API is open)')));
