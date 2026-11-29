import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SLICE_FILES = [
  'chatHelpers.js',
  'chatState.js',
  'chatLegacyMutations.js',
  'chatScopedMutations.js',
  'chatGetters.js',
  'chatStreamActions.js',
  'chatConversationActions.js',
  'chatAgentActions.js',
  'chatStreamEvents.js',
];

export function readChatStoreSource() {
  const parts = [
    fs.readFileSync(path.join(__dirname, '..', 'chat.js'), 'utf8'),
    ...SLICE_FILES.map((file) => fs.readFileSync(path.join(__dirname, file), 'utf8')),
  ];
  return parts.join('\n');
}
