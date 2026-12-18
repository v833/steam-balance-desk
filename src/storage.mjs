import fs from 'node:fs';
import path from 'node:path';

export function atomic(db, work) {
  db.exec('SAVEPOINT desk_write');
  try {
    const result = work();
    db.exec('RELEASE desk_write');
    return result;
  } catch (err) {
    db.exec('ROLLBACK TO desk_write; RELEASE desk_write');
    throw err;
  }
}

export function backupDaily(db, dbPath) {
  if (dbPath === ':memory:') return;
  const dir = path.join(path.dirname(dbPath), 'backups');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const prefix = `${path.basename(dbPath)}-`;
  const day = new Date(Date.now() + 28800000).toISOString().slice(0,10);
  const dest = path.join(dir, `${prefix}${day}.db`);
  if (fs.existsSync(dest)) return;
  const tmp = `${dest}.${process.pid}.tmp`;
  db.prepare('VACUUM INTO ?').run(tmp);
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, dest);
  const files = fs.readdirSync(dir).filter(f => f.startsWith(prefix) && /^\d{4}-\d\d-\d\d\.db$/.test(f.slice(prefix.length))).sort();
  for (const f of files.slice(0, -7)) fs.unlinkSync(path.join(dir, f));
}

export function migrate(db) {
  if (!db.prepare('PRAGMA table_info(daily_history)').all().some(c => c.name === 'volume_source')) {
    atomic(db, () => {
      db.exec(`ALTER TABLE daily_history ADD COLUMN volume_source TEXT;
        UPDATE daily_history SET volume_source = source WHERE volume IS NOT NULL AND source IN ('import','demo');`);
    });
  }
  atomic(db, () => {
    const hasMode = table => db.prepare(`PRAGMA table_info(${table})`).all().some(c => c.name === 'mode');
    if (!hasMode('trades')) db.exec(`ALTER TABLE trades ADD COLUMN mode TEXT NOT NULL DEFAULT 'savings';
      ALTER TABLE trades ADD COLUMN cash_cents INTEGER;
      ALTER TABLE trades ADD COLUMN expense_cents INTEGER NOT NULL DEFAULT 0;`);
    // v2's unique key omitted mode. Copy both sides of the FK before retiring the old tables.
    const legacy = !hasMode('paper_entries') && db.prepare('PRAGMA table_info(paper_entries)').all().length > 0;
    if (legacy) db.exec(`ALTER TABLE paper_entries RENAME TO old_entries;
      ALTER TABLE paper_exits RENAME TO old_exits;`);
    db.exec(`CREATE TABLE IF NOT EXISTS paper_entries (
      id INTEGER PRIMARY KEY, hash TEXT NOT NULL, name TEXT NOT NULL, bought TEXT NOT NULL,
      cost_cents INTEGER NOT NULL, snapshot TEXT NOT NULL, mode TEXT NOT NULL DEFAULT 'savings', UNIQUE(mode,hash,bought));
      CREATE TABLE IF NOT EXISTS paper_exits (
      entry_id INTEGER PRIMARY KEY REFERENCES paper_entries(id) ON DELETE CASCADE, sold TEXT NOT NULL, bid REAL NOT NULL, net_cents INTEGER NOT NULL);`);
    if (legacy) db.exec(`INSERT INTO paper_entries(id,hash,name,bought,cost_cents,snapshot) SELECT id,hash,name,bought,cost_cents,snapshot FROM old_entries;
      INSERT INTO paper_exits SELECT * FROM old_exits;
      DROP TABLE old_exits; DROP TABLE old_entries;`);
  });
  db.exec(`CREATE TABLE IF NOT EXISTS observations (
    id INTEGER PRIMARY KEY, observed TEXT NOT NULL, day TEXT NOT NULL, hash TEXT NOT NULL,
    snapshot TEXT NOT NULL, UNIQUE(hash,observed));
    CREATE INDEX IF NOT EXISTS idx_observation_days ON observations(day,hash);`);
}

const ranges = {
  holdDays: [8,30], steamFeeFactor: [1.15,2], sellProtectionFactor: [1,1.2],
  maxInstantDiscount: [0.01,1], maxNormalDiscount: [0.01,1], maxConservativeDiscount: [0.01,1], maxStressDiscount: [0.01,1.05],
  dailyVolShareCap: [0.001,1], minProtectionReachRate: [0,1], minVolRatio7to30: [0.1,2],
  minRetentionPairs: [30,82], minActiveDays30: [1,30], maxPricePercentile30: [1,100],
  maxBroadDropPct: [0.1,20], maxDrop7d: [0.1,50], maxDrawdown30: [1,50], maxSpreadPct: [1,40],
  roundBudgetCny: [0,50000], dailyBudgetCny: [0,50000], maxExposureCny: [0,50000],
};
const whole = new Set(['holdDays','minRetentionPairs','minActiveDays30','minSteamSellCount','minDomesticSellCount','singleItemHardCap','stagnantHoldDays']);
export function mergeStrategy(base, partial, legacy = false) {
  const merged = { ...base };
  for (const [k, v] of Object.entries(partial || {})) {
    if (!Object.hasOwn(base, k)) continue;
    const [min, max] = ranges[k] || [1,1000];
    if (!Number.isFinite(v) || v < min || v > max || (whole.has(k) && !Number.isInteger(v))) {
      if (legacy) continue;
      throw new Error(`策略参数 ${k} 需在 ${min} 到 ${max} 之间，天数及件数必须为整数`);
    }
    merged[k] = v;
  }
  return merged;
}
