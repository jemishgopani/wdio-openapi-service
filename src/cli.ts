#!/usr/bin/env node
/* eslint-disable no-console */
import { resolve } from 'node:path';
import { existsSync } from 'node:fs';
import { generateHtmlReport } from './lib/html-report-generator.js';

const args = process.argv.slice(2);

function printUsage(): void {
  console.log(`
  Usage: openapi-report [path] [options]

  Generate an HTML report from the OpenAPI coverage JSON.

  Arguments:
    path                  Path to api-coverage.json (default: ./reports/api/api-coverage.json)

  Options:
    -o, --output <path>   Path for HTML output (default: same dir as input, .html extension)
    -h, --help            Show this help

  Examples:
    npx openapi-report
    npx openapi-report reports/api/api-coverage.json
    npx openapi-report reports/api/api-coverage.json -o coverage.html
  `);
}

let inputPath = './reports/api/api-coverage.json';
let outputPath = '';

for (let i = 0; i < args.length; i++) {
  const arg = args[i];
  if (arg === '-h' || arg === '--help') {
    printUsage();
    process.exit(0);
  } else if (arg === '-o' || arg === '--output') {
    outputPath = args[++i];
  } else if (!arg.startsWith('-')) {
    inputPath = arg;
  }
}

inputPath = resolve(inputPath);
if (!outputPath) {
  outputPath = inputPath.replace(/\.json$/, '.html');
}
outputPath = resolve(outputPath);

if (!existsSync(inputPath)) {
  console.error(`Error: Input file not found: ${inputPath}`);
  process.exit(1);
}

generateHtmlReport(inputPath, outputPath);
console.log(`HTML report generated: ${outputPath}`);
