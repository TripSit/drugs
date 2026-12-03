const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const comboSchema = require('../schemas/combos-schema.json');
const drugSchema = require('../schemas/drugs-schema.json');

const root = path.resolve(__dirname, '..');

function fixture(t, change = () => {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'tripsit-compare-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const name of ['scripts', 'schemas', 'types', 'tsconfig.json']) {
    cpSync(path.join(root, name), path.join(dir, name), { recursive: true });
  }
  symlinkSync(path.join(root, 'node_modules'), path.join(dir, 'node_modules'), 'junction');

  const keys = [...comboSchema.definitions.Combos.required]
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }));
  const combos = Object.fromEntries(keys.map((key) => [key, {}]));
  const status = comboSchema.definitions.Status.enum.find((value) => drugSchema.definitions.Status.enum.includes(value));
  const entry = { note: 'Synthetic test fixture', status };
  combos.alcohol.caffeine = { ...entry };
  combos.caffeine.alcohol = { ...entry };
  const drugs = {
    alcohol: { combos: { caffeine: { ...entry } }, name: 'alcohol', pretty_name: 'Fixture A', properties: {} },
    caffeine: { combos: { alcohol: { ...entry } }, name: 'caffeine', pretty_name: 'Fixture B', properties: {} },
  };
  change({ combos, drugs });

  const files = Object.entries({ combos, drugs }).map(([key, value]) => [
    path.join(dir, `${key}.json`),
    JSON.stringify(value, null, 2),
  ]);
  for (const [file, body] of files) writeFileSync(file, body);

  return { dir, files };
}

function run(dir, args = []) {
  const result = spawnSync(process.execPath, [
    '-r', require.resolve('ts-node/register'),
    path.join(dir, 'scripts', 'combosToDrugs.ts'), ...args,
  ], { cwd: dir, encoding: 'utf8' });
  if (result.error) throw result.error;
  return { status: result.status, output: result.stdout + result.stderr };
}

for (const [name, change, expected] of [
  ['matching fixtures', undefined, 0],
  ['a differing factsheet entry', ({ drugs }) => {
    drugs.alcohol.combos.caffeine.note = 'Mismatched fixture';
  }, 1],
  ['a missing reciprocal entry', ({ combos }) => {
    delete combos.caffeine.alcohol;
  }, 1],
]) {
  test(`CI exits ${expected} for ${name} without writing either file`, (t) => {
    const { dir, files } = fixture(t, change);
    const result = run(dir, ['--github-check']);
    assert.equal(result.status, expected, result.output);
    assert.match(result.output, expected ? /Data does not match!/ : /Data matches, you can commit and merge!/);
    for (const [file, original] of files) assert.equal(readFileSync(file, 'utf8'), original);
  });
}

test('local mode still synchronizes a mismatched factsheet', (t) => {
  const { dir, files } = fixture(t, ({ drugs }) => {
    drugs.alcohol.combos.caffeine.note = 'Mismatched fixture';
  });
  const result = run(dir);
  assert.equal(result.status, 0, result.output);
  assert.match(result.output, /Updated files!/);
  const [combosFile, drugsFile] = files.map(([file]) => file);
  const combos = JSON.parse(readFileSync(combosFile, 'utf8'));
  const drugs = JSON.parse(readFileSync(drugsFile, 'utf8'));
  assert.deepEqual(drugs.alcohol.combos.caffeine, combos.alcohol.caffeine);
});
