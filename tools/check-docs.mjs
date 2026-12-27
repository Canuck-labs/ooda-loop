// Checks that a pull request keeps the documents in step with the app (AGENTS.md, "Keep the documents true").
//   node tools/check-docs.mjs <base commit>     PR_BODY holds the pull request's description
// A change to src/ needs a change in docs/specs/ and in CHANGELOG.md, unless the description gives a reason after
// "No change for users:". A module with no spec yet needs only the changelog. Every spec must name the version it was checked against. It can't tell whether a spec is right.
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';

const base = process.argv[2];
if (!base) {
  console.error('Give the base commit: node tools/check-docs.mjs <base commit>');
  process.exit(2);
}
const problems = [];

const changed = execFileSync('git', ['diff', '--name-only', '-z', `${base}...HEAD`], { encoding: 'utf8' }).split('\0').filter(Boolean);
const noUserChange = /^\W*No change for users:\W*\w+/im.test(process.env.PR_BODY ?? '');
const app = changed.filter((f) => f.startsWith('src/') && !f.endsWith('.md'));
const hasSpec = (f) => {
  const module = /^src\/modules\/([^/]+)\//.exec(f)?.[1];
  return !module || existsSync(`docs/specs/${module}.md`);
};
if (app.length && !noUserChange) {
  if (app.some(hasSpec) && !changed.some((f) => f.startsWith('docs/specs/') && !f.endsWith('/README.md'))) problems.push("src/ changed, but no spec in docs/specs/ did.");
  if (!changed.includes('CHANGELOG.md')) problems.push('src/ changed, but CHANGELOG.md did not.');
  if (problems.length) problems.push('If nobody using the tool would notice, write "No change for users:" and the reason in the pull request.');
}

for (const name of (existsSync('docs/specs') ? readdirSync('docs/specs') : []).filter((f) => f.endsWith('.md') && f !== 'README.md')) {
  const top = readFileSync(`docs/specs/${name}`, 'utf8').split('\n').slice(0, 10).join('\n');
  if (!/Confirmed against .*V2\.\d+/.test(top)) problems.push(`docs/specs/${name} doesn't say near its top which version it was confirmed against.`);
}

for (const p of problems) console.error(p);
if (problems.length) process.exit(1);
console.log('Documents are in step.');
