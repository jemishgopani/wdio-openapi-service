/**
 * Runs before every test file. The service adds up the hits it finds in
 * .temp/openapi, so hits left by one test file would show up in another file's
 * report.
 */
const { rmSync } = require('node:fs');
const { join } = require('node:path');

rmSync(join(process.cwd(), '.temp', 'openapi'), { recursive: true, force: true });
