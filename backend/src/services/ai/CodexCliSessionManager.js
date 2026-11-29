import CliSessionManagerBase from './CliSessionManagerBase.js';

export default new CliSessionManagerBase({
  defaultProvider: 'openai-codex',
  logTag: 'CodexCliSessionManager',
  itemLabel: 'Codex thread',
});
