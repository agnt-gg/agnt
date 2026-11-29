import CliSessionManagerBase from './CliSessionManagerBase.js';

export default new CliSessionManagerBase({
  defaultProvider: 'grok-build',
  logTag: 'GrokBuildCliSessionManager',
  itemLabel: 'Grok session',
  filterByProvider: true,
});
