import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const STAGE_FILES = [
  'turnSteerAndMedia.js',
  'turnSetup.js',
  'turnContext.js',
  'turnToolRunner.js',
  'turnTierStreaming.js',
  'turnToolLoop.js',
  'turnFinalizer.js',
  'toolCatalogListing.js',
];

/**
 * Full orchestrator turn pipeline source concatenated in execution order.
 * Mirrors adapterSource.js for structural wiring/ordering guards.
 */
export function readOrchestratorSource() {
  const parts = [
    fs.readFileSync(path.join(__dirname, '..', '..', 'OrchestratorService.js'), 'utf8'),
    ...STAGE_FILES.map((file) => fs.readFileSync(path.join(__dirname, file), 'utf8')),
  ];
  return parts.join('\n');
}
