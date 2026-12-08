'use strict';
// Builds the library into .probe-build and runs all behavioral probes.
const { execFileSync } = require('child_process');
const path = require('path');

const root = path.join(__dirname, '..');

function run(cmd, args, name) {
  console.log(`\n### ${name}`);
  execFileSync(cmd, args, { cwd: root, stdio: 'inherit' });
}

run(
  process.execPath,
  [
    path.join('node_modules', 'typescript', 'bin', 'tsc'),
    '--outDir',
    '.probe-build',
    '--declaration',
    'false',
  ],
  'compile'
);
run(process.execPath, [path.join('probes', 'probe-objects.js')], 'objects');
run(process.execPath, [path.join('probes', 'probe-resources.js')], 'resources');
run(process.execPath, [path.join('probes', 'probe-loop.js')], 'loop');
run(
  process.execPath,
  ['--expose-gc', path.join('probes', 'probe-stability.js')],
  'stability'
);
console.log('\nAll probes passed.');
