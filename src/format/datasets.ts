/**
 * Deterministic big-data sample generators and CSV/JSON import parser.
 */

import type { ColumnSchema, ColumnType, DataRow, Dataset } from './types';

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface DatasetBlueprint {
  id: string;
  name: string;
  description: string;
  defaultRowCount: number;
  defaultPredicate: { column: string; operator: '=' | '>' | '<' | '>=' | '<=' | 'contains'; value: string };
}

export const DATASET_BLUEPRINTS: DatasetBlueprint[] = [
  {
    id: 'iot-telemetry',
    name: 'IoT Sensor Telemetry',
    description: 'Sorted fleet sensor readings with timestamps, repeated device states, float64 metrics, and sparse nulls.',
    defaultRowCount: 6000,
    defaultPredicate: { column: 'region', operator: '=', value: 'eu-west' },
  },
  {
    id: 'ecommerce-orders',
    name: 'E-Commerce Orders',
    description: 'Analytical fact table with categorical dimensions, high-cardinality order IDs, amounts, and fulfillment flags.',
    defaultRowCount: 6000,
    defaultPredicate: { column: 'category', operator: '=', value: 'Cloud Hardware' },
  },
  {
    id: 'clickstream-logs',
    name: 'Web Clickstream Events',
    description: 'Event logs with shared URL prefixes, monotonic timestamps, latency floats, and HTTP status codes.',
    defaultRowCount: 6000,
    defaultPredicate: { column: 'status_code', operator: '=', value: '503' },
  },
  {
    id: 'market-ticks',
    name: 'Market Trade Ticks',
    description: 'High-frequency financial quotes with repeating tickers, tight price deltas, and microsecond-style sequences.',
    defaultRowCount: 6000,
    defaultPredicate: { column: 'symbol', operator: '=', value: 'NVDA' },
  },
];

export function generateDataset(blueprintId: string, rowCount = 6000): Dataset {
  const rng = mulberry32(421337);
  const count = Math.max(200, Math.min(25000, Math.floor(rowCount)));

  if (blueprintId === 'ecommerce-orders') {
    const regions = ['us-east', 'us-west', 'eu-west', 'eu-central', 'ap-south', 'ap-northeast'];
    const categories = ['Cloud Hardware', 'Networking', 'Storage Arrays', 'Optics', 'Power Units', 'Cabling'];
    const channels = ['direct', 'partner', 'marketplace'];
    const schema: ColumnSchema[] = [
      { name: 'order_id', type: 'string', nullable: false },
      { name: 'created_at', type: 'timestamp', nullable: false },
      { name: 'region', type: 'string', nullable: false },
      { name: 'category', type: 'string', nullable: false },
      { name: 'channel', type: 'string', nullable: false },
      { name: 'quantity', type: 'int64', nullable: false },
      { name: 'unit_price', type: 'float64', nullable: false },
      { name: 'priority', type: 'boolean', nullable: false },
      { name: 'coupon_code', type: 'string', nullable: true },
    ];
    const rows: DataRow[] = new Array(count);
    let ts = 1735689600000;
    for (let i = 0; i < count; i++) {
      ts += Math.floor(rng() * 900) + 120;
      const rgBucket = Math.floor((i / count) * regions.length);
      const region = regions[Math.min(regions.length - 1, rgBucket)];
      const cat = categories[Math.floor((i / count) * categories.length) % categories.length];
      rows[i] = {
        order_id: `ord_2026_${String(100000 + i)}`,
        created_at: ts,
        region,
        category: rng() < 0.88 ? cat : categories[Math.floor(rng() * categories.length)],
        channel: channels[Math.floor(rng() * channels.length)],
        quantity: 1 + Math.floor(rng() * 14),
        unit_price: Number((45 + Math.floor(rng() * 240) * 1.25).toFixed(2)),
        priority: rng() < 0.18,
        coupon_code: rng() < 0.72 ? null : `Q4-${['SAVE', 'BULK', 'VIP'][Math.floor(rng() * 3)]}`,
      };
    }
    return {
      id: 'ecommerce-orders',
      name: 'E-Commerce Orders',
      description: 'Analytical fact table with categorical dimensions, high-cardinality IDs, and sparse coupons.',
      schema,
      rows,
    };
  }

  if (blueprintId === 'clickstream-logs') {
    const paths = [
      '/api/v2/catalog/products/list',
      '/api/v2/catalog/products/detail',
      '/api/v2/checkout/cart/items',
      '/api/v2/checkout/payment/intent',
      '/api/v2/account/session/refresh',
      '/api/v2/analytics/events/batch',
    ];
    const methods = ['GET', 'GET', 'GET', 'POST', 'PUT'];
    const schema: ColumnSchema[] = [
      { name: 'event_ts', type: 'timestamp', nullable: false },
      { name: 'request_id', type: 'string', nullable: false },
      { name: 'endpoint', type: 'string', nullable: false },
      { name: 'method', type: 'string', nullable: false },
      { name: 'status_code', type: 'int64', nullable: false },
      { name: 'latency_ms', type: 'float64', nullable: false },
      { name: 'bytes_sent', type: 'int64', nullable: false },
      { name: 'cache_hit', type: 'boolean', nullable: false },
      { name: 'error_msg', type: 'string', nullable: true },
    ];
    const rows: DataRow[] = new Array(count);
    let ts = 1735700000000;
    for (let i = 0; i < count; i++) {
      ts += Math.floor(rng() * 80) + 10;
      const isOutageWindow = i >= Math.floor(count * 0.65) && i < Math.floor(count * 0.78);
      const status = isOutageWindow && rng() < 0.35 ? 503 : rng() < 0.94 ? 200 : 404;
      rows[i] = {
        event_ts: ts,
        request_id: `req_9f2a${String(i).padStart(6, '0')}`,
        endpoint: paths[Math.floor(rng() * paths.length)],
        method: methods[Math.floor(rng() * methods.length)],
        status_code: status,
        latency_ms: Number((status === 503 ? 420 + rng() * 380 : 12 + rng() * 48).toFixed(2)),
        bytes_sent: Math.floor(640 + rng() * 14000),
        cache_hit: status === 200 && rng() < 0.72,
        error_msg: status === 503 ? 'upstream_timeout' : status === 404 ? 'not_found' : null,
      };
    }
    return {
      id: 'clickstream-logs',
      name: 'Web Clickstream Events',
      description: 'Event logs with shared API path prefixes, monotonic timestamps, and localized outage windows.',
      schema,
      rows,
    };
  }

  if (blueprintId === 'market-ticks') {
    const symbols = ['AAPL', 'MSFT', 'GOOG', 'NVDA', 'AMZN', 'META'];
    const venues = ['NASDAQ', 'NYSE', 'ARCA', 'BATS'];
    const schema: ColumnSchema[] = [
      { name: 'tick_ts', type: 'timestamp', nullable: false },
      { name: 'seq_num', type: 'int64', nullable: false },
      { name: 'symbol', type: 'string', nullable: false },
      { name: 'venue', type: 'string', nullable: false },
      { name: 'price', type: 'float64', nullable: false },
      { name: 'volume', type: 'int64', nullable: false },
      { name: 'is_buy', type: 'boolean', nullable: false },
    ];
    const rows: DataRow[] = new Array(count);
    let ts = 1735738200000;
    const basePrices: Record<string, number> = {
      AAPL: 224.5,
      MSFT: 432.2,
      GOOG: 186.7,
      NVDA: 138.4,
      AMZN: 211.9,
      META: 598.3,
    };
    const chunkPerSymbol = Math.ceil(count / symbols.length);
    for (let i = 0; i < count; i++) {
      ts += Math.floor(rng() * 12) + 1;
      const sym = symbols[Math.min(symbols.length - 1, Math.floor(i / chunkPerSymbol))];
      basePrices[sym] = Number((basePrices[sym] + (rng() - 0.495) * 0.18).toFixed(4));
      rows[i] = {
        tick_ts: ts,
        seq_num: 5000000 + i,
        symbol: sym,
        venue: venues[Math.floor(rng() * venues.length)],
        price: basePrices[sym],
        volume: 100 * (1 + Math.floor(rng() * 25)),
        is_buy: rng() < 0.51,
      };
    }
    return {
      id: 'market-ticks',
      name: 'Market Trade Ticks',
      description: 'Clustered ticker blocks with tight price variance and monotonic sequence IDs.',
      schema,
      rows,
    };
  }

  // Default: iot-telemetry
  const regions = ['us-east', 'us-west', 'eu-west', 'eu-central', 'ap-east'];
  const statuses = ['nominal', 'nominal', 'nominal', 'nominal', 'standby', 'warning'];
  const schema: ColumnSchema[] = [
    { name: 'timestamp', type: 'timestamp', nullable: false },
    { name: 'region', type: 'string', nullable: false },
    { name: 'sensor_id', type: 'string', nullable: false },
    { name: 'rack_id', type: 'int64', nullable: false },
    { name: 'temperature_c', type: 'float64', nullable: false },
    { name: 'voltage_v', type: 'float64', nullable: false },
    { name: 'status', type: 'string', nullable: false },
    { name: 'alert_active', type: 'boolean', nullable: false },
    { name: 'diagnostic_note', type: 'string', nullable: true },
  ];
  const rows: DataRow[] = new Array(count);
  let ts = 1735689600000;
  const rowsPerRegion = Math.ceil(count / regions.length);
  for (let i = 0; i < count; i++) {
    ts += 1000 + Math.floor(rng() * 200);
    const regionIdx = Math.min(regions.length - 1, Math.floor(i / rowsPerRegion));
    const region = regions[regionIdx];
    const sensorNum = regionIdx * 40 + (i % 40);
    const status = statuses[Math.floor(rng() * statuses.length)];
    const temp = 21.5 + regionIdx * 3.8 + Math.sin(i * 0.01) * 2.4 + (rng() - 0.5) * 0.6;
    const isWarning = status === 'warning';
    rows[i] = {
      timestamp: ts,
      region,
      sensor_id: `sn_${region.replace('-', '_')}_${String(sensorNum).padStart(3, '0')}`,
      rack_id: 100 + Math.floor(i / 60),
      temperature_c: Number(temp.toFixed(3)),
      voltage_v: Number((12.02 + (rng() - 0.5) * 0.14).toFixed(4)),
      status,
      alert_active: isWarning,
      diagnostic_note: isWarning ? 'thermal_threshold_near' : null,
    };
  }
  return {
    id: 'iot-telemetry',
    name: 'IoT Sensor Telemetry',
    description: 'Clustered regional telemetry with monotonic timestamps, repeated statuses, and sparse diagnostics.',
    schema,
    rows,
  };
}

function inferColumnType(values: unknown[]): ColumnType {
  let hasBool = false;
  let hasNum = false;
  let hasFloat = false;
  let hasStr = false;
  let allTimestampLike = true;
  let nonNull = 0;

  for (const v of values) {
    if (v === null || v === undefined || v === '') continue;
    nonNull++;
    if (typeof v === 'boolean' || v === 'true' || v === 'false') {
      hasBool = true;
      continue;
    }
    const n = typeof v === 'number' ? v : Number(v);
    if (typeof v === 'number' || (typeof v === 'string' && v.trim() !== '' && Number.isFinite(n))) {
      hasNum = true;
      if (!Number.isInteger(n)) hasFloat = true;
      if (!(n >= 1_000_000_000_000 && n <= 4_102_444_800_000 && Number.isInteger(n))) {
        allTimestampLike = false;
      }
      continue;
    }
    hasStr = true;
    allTimestampLike = false;
  }

  if (nonNull === 0) return 'string';
  if (hasStr) return 'string';
  if (hasBool && !hasNum) return 'boolean';
  if (hasNum && !hasFloat && allTimestampLike) return 'timestamp';
  if (hasNum && hasFloat) return 'float64';
  if (hasNum) return 'int64';
  return 'string';
}

function parseCsvLine(line: string): string[] {
  const result: string[] = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"' && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        cur += ch;
      }
    } else {
      if (ch === '"') {
        inQuotes = true;
      } else if (ch === ',') {
        result.push(cur);
        cur = '';
      } else {
        cur += ch;
      }
    }
  }
  result.push(cur);
  return result;
}

export function parseCustomDataset(rawText: string, name = 'Imported Dataset'): Dataset {
  const trimmed = rawText.trim();
  if (!trimmed) {
    throw new Error('Input is empty. Paste JSON array or CSV rows.');
  }

  let rawObjects: Record<string, unknown>[];

  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    const parsed = JSON.parse(trimmed);
    const arr = Array.isArray(parsed) ? parsed : [parsed];
    if (arr.length === 0 || typeof arr[0] !== 'object' || arr[0] === null) {
      throw new Error('JSON must be an array of row objects.');
    }
    rawObjects = arr as Record<string, unknown>[];
  } else {
    const lines = trimmed.split(/\r?\n/).filter((l) => l.trim().length > 0);
    if (lines.length < 2) {
      throw new Error('CSV must include a header row and at least one data row.');
    }
    const headers = parseCsvLine(lines[0]).map((h) => h.trim()).filter(Boolean);
    if (headers.length === 0) {
      throw new Error('CSV header row has no column names.');
    }
    rawObjects = lines.slice(1).map((line) => {
      const cells = parseCsvLine(line);
      const obj: Record<string, unknown> = {};
      headers.forEach((h, idx) => {
        obj[h] = cells[idx] ?? '';
      });
      return obj;
    });
  }

  const colNames = Array.from(
    rawObjects.reduce((set, obj) => {
      Object.keys(obj).forEach((k) => set.add(k));
      return set;
    }, new Set<string>())
  );

  if (colNames.length === 0) {
    throw new Error('No columns found in imported data.');
  }

  const schema: ColumnSchema[] = colNames.map((colName) => {
    const sample = rawObjects.slice(0, 200).map((r) => r[colName]);
    const type = inferColumnType(sample);
    const nullable = rawObjects.some((r) => r[colName] === null || r[colName] === undefined || r[colName] === '');
    return { name: colName, type, nullable };
  });

  const rows: DataRow[] = rawObjects.map((obj) => {
    const row: DataRow = {};
    for (const col of schema) {
      const v = obj[col.name];
      if (v === null || v === undefined || v === '') {
        row[col.name] = null;
      } else if (col.type === 'boolean') {
        row[col.name] = v === true || String(v).toLowerCase() === 'true' || v === 1 || v === '1';
      } else if (col.type === 'int64' || col.type === 'timestamp' || col.type === 'float64') {
        const n = Number(v);
        row[col.name] = Number.isFinite(n) ? n : null;
      } else {
        row[col.name] = String(v);
      }
    }
    return row;
  });

  return {
    id: `custom-${Date.now()}`,
    name,
    description: `Custom imported dataset (${rows.length.toLocaleString()} rows, ${schema.length} columns).`,
    schema,
    rows,
  };
}
