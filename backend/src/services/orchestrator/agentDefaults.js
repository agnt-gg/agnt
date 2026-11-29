import UserModel from '../../models/UserModel.js';

export async function applyUserDefaultProviderModel(agent, userId, label) {
  if (agent.provider && agent.model) return;

  const userSettings = await UserModel.getUserSettings(userId);
  if (!agent.provider) agent.provider = userSettings?.selectedProvider;
  if (!agent.model) agent.model = userSettings?.selectedModel;

  if (!agent.provider || !agent.model) {
    throw new Error(
      `Cannot save ${label}: no provider/model on the agent record and no selected provider/model in user settings. ` +
      `Configure a default provider and model in settings first.`
    );
  }
  console.log(`Set default provider/model for ${label}: ${agent.provider}/${agent.model}`);
}
