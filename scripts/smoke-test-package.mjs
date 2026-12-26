// Checks the package as a consumer gets it: pack it, install the tarball into
// a new project in a temporary directory, run the bin and import every
// `exports` subpath. Run `npm run build` first.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const packageJson = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));

/**
 * Runs a command and fails the smoke test when it does not exit with 0.
 * @param {string} command The command.
 * @param {string[]} arguments_ Its arguments.
 * @param {string} cwd The directory to run it in.
 * @returns {string} What it wrote to stdout.
 */
function run(command, arguments_, cwd) {
  const r = spawnSync(command, arguments_, { cwd, encoding: 'utf8' });
  if (r.status !== 0) {
    throw new Error(
      `${command} ${arguments_.join(' ')} exited with ${r.status ?? r.signal}\n${r.stdout}\n${r.stderr}`
    );
  }
  return r.stdout;
}

const builtFiles = [
  ...Object.values(packageJson.exports).flatMap((entry) => Object.values(entry)),
  ...Object.values(packageJson.bin),
];
for (const file of builtFiles) {
  if (!existsSync(path.join(root, file))) {
    throw new Error(`${file} does not exist. Run npm run build first.`);
  }
}

const work = mkdtempSync(path.join(tmpdir(), 'ptal-package-'));
try {
  const [packed] = JSON.parse(
    run('npm', ['pack', '--json', '--ignore-scripts', '--pack-destination', work], root)
  );
  const tarball = path.join(work, packed.filename);

  const packedPaths = packed.files.map((f) => f.path);
  const allowed = ['dist/', 'schema/', 'skills/', 'LICENSE', 'README.md', 'package.json'];
  const stray = packedPaths.filter((p) =>
    allowed.every((a) => (a.endsWith('/') ? !p.startsWith(a) : p !== a))
  );
  if (stray.length > 0) throw new Error(`the package includes unexpected files: ${stray}`);

  const skills = ['self-review', 'code-review', 'address-review-comments'];
  const missing = skills.map((s) => `skills/${s}/SKILL.md`).filter((p) => !packedPaths.includes(p));
  if (missing.length > 0) throw new Error(`the package is missing skills: ${missing}`);
  console.log('ok skills');

  const project = path.join(work, 'project');
  mkdirSync(project);
  writeFileSync(
    path.join(project, 'package.json'),
    `${JSON.stringify({ name: 'smoke', private: true, type: 'module' }, null, 2)}\n`
  );
  run('npm', ['install', '--no-audit', '--no-fund', '--ignore-scripts', tarball], project);

  // Both command names: ptal, and agent-review for one release.
  for (const name of Object.keys(packageJson.bin)) {
    const help = run(path.join(project, 'node_modules', '.bin', name), ['--help'], project);
    if (!/Usage: ptal/.test(help)) throw new Error(`unexpected ${name} --help output:\n${help}`);
    console.log(`ok bin: ${name} --help`);
  }

  for (const subpath of Object.keys(packageJson.exports)) {
    const specifier = path.posix.join(packageJson.name, subpath);
    const keys = run(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `const m = await import(${JSON.stringify(specifier)}); console.log(Object.keys(m).length);`,
      ],
      project
    );
    if (Number(keys) === 0) throw new Error(`${specifier} exports nothing`);
    console.log(`ok import: ${specifier}`);
  }

  const { VERSION } = await import(
    pathToFileURL(path.join(project, 'node_modules', packageJson.name, 'dist', 'index.js')).href
  );
  if (VERSION !== packageJson.version) {
    throw new Error(`VERSION is ${VERSION}, package.json says ${packageJson.version}`);
  }
  console.log('ok version');
} finally {
  rmSync(work, { recursive: true, force: true });
}
