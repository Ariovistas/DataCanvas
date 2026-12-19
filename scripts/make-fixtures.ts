/** Deterministic synthetic fixtures (seeded). Run: npm run fixtures */
import { writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';

function mulberry32(seed: number) {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const out = path.resolve(process.argv[2] ?? 'fixtures');
mkdirSync(out, { recursive: true });

// 1. The 10-row first-slice fixture from the plan.
writeFileSync(
  path.join(out, 'slice-10.csv'),
  [
    'station,ts,temperature [°C],humidity [%]',
    'north,2026-03-01 00:00,4.25,71',
    'north,2026-03-01 06:00,6.5,68',
    'south,2026-03-01 00:00,9.75,80',
    'south,2026-03-01 06:00,,82',
    'east,2026-03-01 00:00,-1.5,64',
    'east,2026-03-01 06:00,0.25,61',
    'west,2026-03-01 00:00,12,90',
    'west,2026-03-01 06:00,13.5,88',
    'north,2026-03-01 12:00,8.75,59',
    'south,2026-03-01 12:00,15.25,',
  ].join('\n') + '\n',
);

// 2. Sensor data: 2,000 rows, missing values flagged.
{
  const rnd = mulberry32(64);
  const stations = ['north', 'south', 'east', 'west', 'ridge'];
  const lines = ['ts,station,temperature [°C],uncertainty [°C],pressure [hPa],valid'];
  const start = Date.UTC(2026, 0, 1);
  for (let i = 0; i < 2000; i++) {
    const st = stations[i % stations.length];
    const ts = new Date(start + Math.floor(i / stations.length) * 3_600_000).toISOString().slice(0, 16).replace('T', ' ');
    const hour = Math.floor(i / stations.length) % 24;
    const base = { north: 3, south: 11, east: 7, west: 9, ridge: -2 }[st]!;
    const temp = base + 6 * Math.sin(((hour - 8) / 24) * 2 * Math.PI) + (rnd() - 0.5) * 3;
    const missing = rnd() < 0.03;
    const unc = 0.1 + rnd() * 0.4;
    const pressure = 1013 - base * 1.5 + (rnd() - 0.5) * 8;
    lines.push([ts, st, missing ? '' : temp.toFixed(2), unc.toFixed(3), pressure.toFixed(1), missing ? 'false' : 'true'].join(','));
  }
  writeFileSync(path.join(out, 'sensors.csv'), lines.join('\n') + '\n');
}

// 3. Sales data: 600 rows, money as integer minor units (cents).
{
  const rnd = mulberry32(31);
  const regions = ['Pune', 'Mumbai', 'Nagpur', 'Nashik'];
  const cats = ['Notebooks', 'Pens', 'Bags', 'Calculators'];
  const price = { Notebooks: 4500, Pens: 1200, Bags: 89900, Calculators: 129900 } as Record<string, number>;
  const lines = ['order_date,region,category,quantity,unit_price_minor,discount_minor'];
  for (let i = 0; i < 600; i++) {
    const d = new Date(Date.UTC(2026, 0, 1) + Math.floor(rnd() * 334) * 86_400_000).toISOString().slice(0, 10);
    const cat = cats[Math.floor(rnd() * cats.length)];
    const q = 1 + Math.floor(rnd() * 12);
    const disc = rnd() < 0.2 ? Math.floor(rnd() * 500) * 10 : 0;
    lines.push([d, regions[Math.floor(rnd() * regions.length)], cat, q, price[cat], disc].join(','));
  }
  writeFileSync(path.join(out, 'sales.csv'), lines.join('\n') + '\n');
}

// 4. Benign malformed files that must be rejected without a partial import.
writeFileSync(path.join(out, 'malformed-width.csv'), 'a,b,c\n1,2,3\n4,5\n6,7,8\n');
writeFileSync(path.join(out, 'malformed-quote.csv'), 'a,b\n1,"open\n2,3\n');

// 5. Lookup tables for the one bounded equijoin (many-to-one, unique keys). All synthetic.
writeFileSync(
  path.join(out, 'stations.csv'),
  [
    'station,site,region,elevation [m],latitude,longitude,commissioned',
    'north,Pine Hollow,Highlands,820,47.512,11.204,2019-04-02',
    'south,Salt Flats,Lowlands,12,46.101,11.877,2018-09-17',
    'east,Mill Bridge,Valley,240,46.833,12.405,2020-06-30',
    'west,Lantern Bay,Coast,3,46.902,10.588,2021-03-11',
    'ridge,Eagle Ridge,Highlands,1640,47.244,11.731,2022-10-05',
    'summit,Old Summit,Highlands,2210,47.401,11.950,2023-07-21',
  ].join('\n') + '\n',
);
writeFileSync(
  path.join(out, 'regions.csv'),
  ['region,zone,stores,launched', 'Pune,West,14,2019-01-15', 'Mumbai,West,22,2017-06-01', 'Nagpur,Central,6,2021-02-20', 'Nashik,North,4,2022-11-05'].join('\n') + '\n',
);

// 6. The same sales data with a semicolon delimiter (European-style export) for delimiter sniffing.
{
  const rnd = mulberry32(7);
  const lines = ['order_id;order_date;region;category;quantity;unit_price_minor'];
  const cats = ['Notebooks', 'Pens', 'Bags', 'Calculators'];
  for (let i = 0; i < 40; i++) {
    const d = new Date(Date.UTC(2026, 2, 1) + Math.floor(rnd() * 30) * 86_400_000).toISOString().slice(0, 10);
    lines.push([1000 + i, d, ['Pune', 'Mumbai'][i % 2], cats[i % 4], 1 + Math.floor(rnd() * 6), [4500, 1200, 89900, 129900][i % 4]].join(';'));
  }
  writeFileSync(path.join(out, 'sales-semicolon.csv'), lines.join('\n') + '\n');
}

// 7. A dirty sensor export: a few bad rows, for the opt-in quarantine import.
writeFileSync(
  path.join(out, 'sensors-dirty.csv'),
  [
    'ts,station,temperature [°C],valid',
    '2026-02-01 00:00,north,1.5,true',
    '2026-02-01 01:00,north,1.25,true',
    '2026-02-01 02:00,north,n/a,false',
    '2026-02-01 03:00,north,0.75',
    '2026-02-01 04:00,north,0.5,true',
    '2026-02-31 05:00,north,0.25,true',
    '2026-02-01 06:00,north,0.5,true,extra',
    '2026-02-01 07:00,north,1.0,true',
  ].join('\n') + '\n',
);

// 8. Adversarial but benign labels: markup, SQL-looking text, spreadsheet formulas, unicode.
writeFileSync(
  path.join(out, 'adversarial-labels.csv'),
  [
    'label,"note, with comma",amount',
    '"<img src=x onerror=alert(1)>","<b>bold</b>",1',
    "\"x'); DROP TABLE t; --\",\"[temperature] * 2\",2",
    '=1+2,@SUM(A1),3',
    '"multi',
    'line",tab\there,4',
    'Ünïcødé ✓,"quote "" inside",5',
  ].join('\n') + '\n',
);

// 9. Optional large file for benchmarks: npm run fixtures -- <dir> --large 200000
const li = process.argv.indexOf('--large');
if (li > 0) {
  const n = Number(process.argv[li + 1] ?? 200_000);
  const rnd = mulberry32(99);
  const stations = ['north', 'south', 'east', 'west', 'ridge'];
  const start = Date.UTC(2025, 0, 1);
  const parts: string[] = ['ts,station,temperature [°C],uncertainty [°C],pressure [hPa],valid\n'];
  for (let i = 0; i < n; i++) {
    const st = stations[i % 5];
    const ts = new Date(start + Math.floor(i / 5) * 60_000).toISOString().slice(0, 16).replace('T', ' ');
    const t = (rnd() - 0.5) * 30;
    parts.push(`${ts},${st},${t.toFixed(2)},${(0.1 + rnd() * 0.4).toFixed(3)},${(1000 + rnd() * 20).toFixed(1)},true\n`);
  }
  writeFileSync(path.join(out, `sensors-${n}.csv`), parts.join(''));
}
console.log(`Fixtures written to ${out}`);
