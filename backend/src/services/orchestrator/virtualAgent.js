const virtualAgents = new WeakMap();

export const getVirtualAgent = (context) => virtualAgents.get(context) || null;

export const setVirtualAgent = (context, agent) => {
  virtualAgents.set(context, agent);
};
