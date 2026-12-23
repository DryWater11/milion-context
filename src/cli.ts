#!/usr/bin/env node
import manifest from '../package.json' with { type: 'json' };

const args = process.argv.slice(2);

if (args.length === 1 && args[0] === '--version') {
  console.log(manifest.version);
} else {
  console.error('usage: mc --version');
  process.exitCode = 2;
}
