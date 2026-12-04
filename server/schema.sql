-- โน้ตเนตร back office database (Cloudflare D1). Run once in the D1 console.
CREATE TABLE IF NOT EXISTS devices (id TEXT PRIMARY KEY, first_day INTEGER, last_day INTEGER, mode TEXT, left INTEGER, ver TEXT, sa INTEGER);
CREATE TABLE IF NOT EXISTS codes (id TEXT PRIMARY KEY, note TEXT, days INTEGER, issued INTEGER, max_dev INTEGER DEFAULT 2, revoked INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS uses (cid TEXT, dev TEXT, day INTEGER, PRIMARY KEY (cid, dev));
CREATE INDEX IF NOT EXISTS i_devices_last ON devices (last_day);
