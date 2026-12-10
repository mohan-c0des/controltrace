import fs from 'node:fs';
import path from 'node:path';

const TARGET_DIRS = ['src/domain', 'src/adapters'];
const FORBIDDEN = /(sample|demo|pack|fixture|seed)/i;
const EXTENSIONS = new Set(['.ts', '.tsx', '.js', '.mjs', '.cjs']);

function walk(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walk(full));
    } else if (EXTENSIONS.has(path.extname(entry.name))) {
      results.push(full);
    }
  }
  return results;
}

const violations: string[] = [];

for (const dir of TARGET_DIRS) {
  for (const file of walk(dir)) {
    const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
    lines.forEach((line, idx) => {
      const match = line.match(FORBIDDEN);
      if (match) {
        violations.push(`${file}:${idx + 1} — forbidden term "${match[0]}"`);
      }
    });
  }
}

if (violations.length > 0) {
  console.error('G1 anti-fixture guard FAILED:\n' + violations.map((v) => `  - ${v}`).join('\n'));
  process.exit(1);
}

console.log('G1 anti-fixture guard PASSED (src/domain and src/adapters are clean).');