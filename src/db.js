// Tiny JSON-file store. Good enough for a demo or a single small clinic;
// swap for Postgres/SQLite before real-world scale.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const DIR = path.resolve(process.env.DATA_DIR || './data');
const FILE = path.join(DIR, 'db.json');

function blank() { return { calls: [], appointments: [], messages: [] }; }

function loadFile() {
  try { return { ...blank(), ...JSON.parse(fs.readFileSync(FILE, 'utf8')) }; }
  catch { return blank(); }
}

export const db = loadFile();

let timer = null;
export function save() {
  clearTimeout(timer);
  timer = setTimeout(flush, 100);
}
export function flush() {
  fs.mkdirSync(DIR, { recursive: true });
  const tmp = FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(db, null, 1));
  fs.renameSync(tmp, FILE);
}
export function reset() {
  Object.assign(db, blank());
  flush();
}

export const newId = (prefix) => `${prefix}_${crypto.randomBytes(6).toString('hex')}`;

export function confirmationCode() {
  const A = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  let c;
  do { c = Array.from(crypto.randomBytes(6), b => A[b % A.length]).join(''); }
  while (db.appointments.some(a => a.code === c));
  return c;
}
