let lookupFn = () => false;

/** Register the predicate used to check whether a plugin tool is installed. */
export function registerPluginToolLookup(fn) {
  lookupFn = typeof fn === 'function' ? fn : () => false;
}

export function hasInstalledPluginTool(toolType) {
  return Boolean(lookupFn(toolType));
}
