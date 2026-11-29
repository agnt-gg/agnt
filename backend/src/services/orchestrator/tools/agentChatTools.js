import fetch from 'node-fetch';
import AGNT from '../../../libs/agnt2.js';
import AuthManager from '../../auth/AuthManager.js';
import { broadcast, RealtimeEvents } from '../../../utils/realtimeSync.js';
import { resolveAccountAi, resolveAccountImageProvider } from '../../ai/accountAi.js';

export const agentChatTools = {

  agnt_agents: {
    schema: {
      type: 'function',
      function: {
        name: 'agnt_agents',
        description:
          'Manages AGNT agents. Allows creating, listing, retrieving details, updating, and deleting agents. User authentication is required for these operations.',
        parameters: {
          type: 'object',
          properties: {
            operation: {
              type: 'string',
              enum: ['create_agent', 'list_agents', 'get_agent_details', 'update_agent', 'delete_agent'],
              description: 'The AGNT agent operation to perform.',
            },
            agent_id: {
              type: 'string',
              description: "The ID of the AGNT agent. Required for 'get_agent_details', 'update_agent', and 'delete_agent'.",
            },
            agent_data: {
              type: 'object',
              description:
                "Configuration object for creating or updating an agent. Required for 'create_agent' and 'update_agent' operations. Consult the properties of this object for detailed field requirements.",
              properties: {
                name: {
                  type: 'string',
                  description: 'The name of the agent. This is required for creation.',
                },
                description: {
                  type: 'string',
                  description: 'A brief description of what the agent does or is intended for.',
                },
                status: {
                  type: 'string',
                  enum: ['active', 'inactive'],
                  description: 'The operational status of the agent.',
                  default: 'active',
                },
                icon: {
                  type: 'string',
                  description: "An emoji or a short string identifier for the agent's icon (e.g., '🤖', '📈', 'marketing-icon').",
                },
                category: {
                  type: 'string',
                  description: "A category to classify the agent (e.g., 'marketing', 'data_analysis', 'customer_support').",
                },
                assignedTools: {
                  type: 'array',
                  items: { type: 'string' },
                  description: 'An array of tool IDs that this agent is permitted to use.',
                  default: [],
                },
                assignedWorkflows: {
                  type: 'array',
                  items: { type: 'string' },
                  description: 'An array of workflow IDs that this agent can trigger or manage.',
                  default: [],
                },
                creditLimit: {
                  type: 'number',
                  description: 'The credit limit allocated to this agent. This is required for creation.',
                  default: 1000,
                },
                creditsUsed: {
                  type: 'number',
                  description: 'The amount of credits already consumed by this agent. This is required for creation.',
                  default: 0,
                },
                // Optional fields, more relevant for updates or detailed configurations
                lastActive: {
                  type: 'string',
                  format: 'date-time',
                  description: 'Timestamp of when the agent was last active. Usually system-set on update.',
                },
                successRate: {
                  type: 'number',
                  minimum: 0,
                  maximum: 100,
                  description: 'The success rate of the agent, as a percentage from 0 to 100. Usually system-calculated.',
                },
              },
              required: ['name', 'creditLimit', 'creditsUsed'], // Fields that MUST be present in agent_data for creation
              additionalProperties: true, // Allows backend to be flexible, but LLM should primarily use defined properties.
            },
          },
          required: ['operation'],
        },
      },
    },
    execute: async ({ operation, agent_id: rawAgentId, agent_data }, authToken) => {
      let agent_id = rawAgentId;
      console.log(`Tool call: agnt_agents with operation: ${operation}`);

      if (!authToken) {
        return JSON.stringify({ success: false, error: 'User authentication token is required for AGNT agent operations.' });
      }

      let userApiKey = authToken;
      if (authToken.toLowerCase().startsWith('bearer ')) {
        userApiKey = authToken.substring(7);
      }
      const agnt = new AGNT(userApiKey); // Uses user's token

      // Resolve agent_id: if the LLM passed a name instead of a UUID, look it up
      if (agent_id && !agent_id.match(/^[0-9a-f]{8}-[0-9a-f]{4}-/i)) {
        try {
          const agents = await agnt.agents.list();
          const list = Array.isArray(agents) ? agents : agents?.agents || [];
          const exactMatch = list.find(
            (a) => a.name && a.name.toLowerCase() === agent_id.toLowerCase()
          );
          const partialMatch = !exactMatch && list.find(
            (a) => a.name && a.name.toLowerCase().includes(agent_id.toLowerCase())
          );
          const match = exactMatch || partialMatch;
          if (match) {
            console.log(`[agnt_agents] Resolved agent name "${agent_id}" → ID "${match.id}" (${match.name})`);
            agent_id = match.id;
          } else {
            console.warn(`[agnt_agents] No agent found matching name "${agent_id}". Available: ${list.map(a => a.name).join(', ')}`);
          }
        } catch (e) {
          console.warn(`[agnt_agents] Failed to resolve agent name "${agent_id}":`, e.message);
        }
      }

      try {
        let result;
        switch (operation) {
          case 'create_agent':
            if (!agent_data || typeof agent_data !== 'object') {
              return JSON.stringify({ success: false, error: "agent_data (object) is required for 'create_agent'." });
            }
            // The agnt.agents.create method in agnt2.js handles wrapping { agent: agent_data }
            result = await agnt.agents.create(agent_data);
            break;

          case 'list_agents':
            const agentsList = await agnt.agents.list(); // agnt2.js handles unwrapping .agents
            // Remove icon data from each agent
            if (Array.isArray(agentsList)) {
              result = agentsList.map((agent) => {
                const { icon, ...agentWithoutIcon } = agent;
                return agentWithoutIcon;
              });
            } else if (agentsList && typeof agentsList === 'object' && Array.isArray(agentsList.agents)) {
              // Handle cases where the list might be nested under an 'agents' property
              result = {
                ...agentsList,
                agents: agentsList.agents.map((agent) => {
                  const { icon, ...agentWithoutIcon } = agent;
                  return agentWithoutIcon;
                }),
              };
            } else {
              // If the structure is unexpected, return as is but log a warning
              console.warn('Unexpected format for agents list, icon removal might not be complete:', agentsList);
              result = agentsList;
            }
            break;

          case 'get_agent_details':
            if (!agent_id) {
              return JSON.stringify({ success: false, error: "agent_id is required for 'get_agent_details'." });
            }
            result = await agnt.agents.get(agent_id);
            break;

          case 'update_agent':
            if (!agent_id) {
              return JSON.stringify({ success: false, error: "agent_id is required for 'update_agent'." });
            }
            if (!agent_data || typeof agent_data !== 'object') {
              return JSON.stringify({ success: false, error: "agent_data (object) is required for 'update_agent'." });
            }
            // The agnt.agents.update method in agnt2.js handles wrapping { agent: agent_data }
            result = await agnt.agents.update(agent_id, agent_data);
            break;

          case 'delete_agent':
            if (!agent_id) {
              return JSON.stringify({ success: false, error: "agent_id is required for 'delete_agent'." });
            }
            await agnt.agents.delete(agent_id);
            result = { message: `Agent ${agent_id} deleted successfully.` };
            break;

          default:
            return JSON.stringify({ success: false, error: `Unknown AGNT agent operation: ${operation}` });
        }
        return JSON.stringify({ success: true, operation, result });
      } catch (error) {
        console.error(`AGNT agent operation '${operation}' failed:`, error);
        const errorMessage = error.response?.data?.message || error.message || 'An unknown error occurred with AGNT agents module.';
        const errorDetails = error.response?.data?.details || error.toString();
        return JSON.stringify({ success: false, error: `AGNT agent operation '${operation}' failed: ${errorMessage}`, details: errorDetails });
      }
    },
  },

  agnt_auth: {
    schema: {
      type: 'function',
      function: {
        name: 'agnt_auth',
        description:
          'Manages authentication providers and API keys via the AGNT auth system. Requires AGNT_API_KEY for authorization with the remote auth server. When a task needs an app the user has not connected, call connect_provider: the chat shows the user a Connect button for it. Never paste the auth URL; tell them to press Connect.',
        parameters: {
          type: 'object',
          properties: {
            operation: {
              type: 'string',
              enum: [
                'list_providers',
                'create_provider',
                'update_provider',
                'delete_provider',
                'get_provider_details',
                'store_api_key',
                'connect_provider',
                'disconnect_provider',
                'get_connected_apps',
                'check_provider_token',
              ],
              description:
                'The AGNT auth operation to perform. Note: there is deliberately no operation that ' +
                'returns a credential value — use check_provider_token to confirm a provider is usable.',
            },
            provider_id: {
              type: 'string',
              description:
                "The ID of the auth provider. Required for 'update_provider', 'delete_provider', 'get_provider_details', 'store_api_key', 'check_provider_token'.",
            },
            provider_name: {
              type: 'string',
              description:
                "The name of the provider (e.g., 'google', 'github'). Required for 'connect_provider', 'disconnect_provider'. This often matches the provider_id but is used for user-facing connection flows.",
            },
            provider_data: {
              type: 'object',
              description:
                "Provider configuration JSON for 'create_provider' / 'update_provider'. " +
                "Field names MUST be camelCase (the cloud API does not accept snake_case and will silently drop unknown keys, then fail NOT NULL on connection_type with a 500). " +
                "Common fields: id, name, icon, categories (array of strings), connectionType ('oauth' | 'apikey'), instructions, customPrompt, isGlobal (admin only). " +
                "OAuth-only fields: redirectUri, scope, authUrl, authParams, tokenUrl, tokenParams, tokenHeaders, refreshUrl, refreshParams, refreshHeaders, providerCode. " +
                "Do NOT send: connection_type, custom_prompt, is_global, supports_refresh — those keys are ignored.",
              additionalProperties: true,
            },
            api_key_string: {
              type: 'string',
              description: "The API key string to store. Required for 'store_api_key'.",
            },
            // NOTE: 'retrieve_api_key' and 'get_valid_token' were removed from the
            // enum above. See the switch below for why.
          },
          required: ['operation'],
        },
      },
    },
    execute: async ({ operation, provider_id, provider_name, provider_data, api_key_string }, authToken) => {
      console.log(`Tool call: agnt_auth with operation: ${operation}`);

      if (!authToken) {
        return JSON.stringify({
          success: false,
          error: 'User authentication token is required for AGNT auth operations.',
        });
      }

      // Extract the JWT token and use it for AGNT authentication
      let userApiKey = authToken;
      if (authToken.toLowerCase().startsWith('bearer ')) {
        userApiKey = authToken.substring(7);
      }
      const agnt = new AGNT(userApiKey); // Uses user's JWT token instead of hardcoded AGNT_API_KEY

      try {
        let result;
        switch (operation) {
          case 'list_providers':
            result = await agnt.auth.listProviders();
            break;
          case 'create_provider':
            if (!provider_data || typeof provider_data !== 'object') {
              return JSON.stringify({ success: false, error: "provider_data (object) is required for 'create_provider'." });
            }
            result = await agnt.auth.createProvider(provider_data);
            broadcast(RealtimeEvents.PROVIDER_CREATED, { providerId: provider_data.id });
            break;
          case 'update_provider':
            if (!provider_id) {
              return JSON.stringify({ success: false, error: "provider_id is required for 'update_provider'." });
            }
            if (!provider_data || typeof provider_data !== 'object') {
              return JSON.stringify({ success: false, error: "provider_data (object) is required for 'update_provider'." });
            }
            result = await agnt.auth.updateProvider(provider_id, provider_data);
            broadcast(RealtimeEvents.PROVIDER_UPDATED, { providerId: provider_id });
            break;
          case 'delete_provider':
            if (!provider_id) {
              return JSON.stringify({ success: false, error: "provider_id is required for 'delete_provider'." });
            }
            result = await agnt.auth.deleteProvider(provider_id);
            broadcast(RealtimeEvents.PROVIDER_DELETED, { providerId: provider_id });
            break;
          case 'get_provider_details':
            if (!provider_id) {
              return JSON.stringify({ success: false, error: "provider_id is required for 'get_provider_details'." });
            }
            result = await agnt.auth.getProvider(provider_id);
            break;
          case 'store_api_key':
            if (!provider_id) {
              return JSON.stringify({ success: false, error: "provider_id is required for 'store_api_key'." });
            }
            if (!api_key_string) {
              return JSON.stringify({ success: false, error: "api_key_string is required for 'store_api_key'." });
            }
            result = await agnt.auth.storeApiKey(provider_id, api_key_string);
            break;
          case 'connect_provider':
            if (!provider_name) {
              return JSON.stringify({ success: false, error: "provider_name is required for 'connect_provider'." });
            }
            result = await agnt.auth.connectProvider(provider_name); // Returns { authUrl: "..." }
            break;
          case 'disconnect_provider':
            if (!provider_name) {
              return JSON.stringify({ success: false, error: "provider_name is required for 'disconnect_provider'." });
            }
            result = await agnt.auth.disconnectProvider(provider_name);
            break;
          case 'get_connected_apps':
            result = await agnt.auth.getConnectedApps();
            break;
          /**
           * CREDENTIAL VALUES MUST NOT LEAVE THIS FUNCTION.
           *
           * Whatever `result` holds is serialized on the next line and returned
           * as a tool result, which means it is (1) transmitted verbatim to the
           * model provider — OpenAI, Anthropic, Google — and retained by them,
           * (2) written to the conversations table, and (3) rendered in the chat
           * UI and in any exported transcript.
           *
           * Do not assume something downstream will scrub it. Treat this
           * return value as published the moment it is written.
           *
           * The two operations that returned stored values are gone. This
           * replacement answers the question an agent actually needs — "can I
           * use this provider?" — without the value. Code that genuinely needs
           * the credential calls AuthManager.getValidAccessToken() inside the
           * Node process, where it never enters the transcript.
           */
          case 'check_provider_token': {
            if (!provider_id) {
              return JSON.stringify({ success: false, error: "provider_id is required for 'check_provider_token'." });
            }
            const probe = await agnt.auth.getValidToken(provider_id);
            const token = probe?.access_token ?? probe;
            result = {
              provider_id,
              usable: Boolean(token),
              // A length is not reversible and makes "empty string stored" and
              // "nothing stored" distinguishable when debugging.
              token_length: typeof token === 'string' ? token.length : 0,
            };
            break;
          }
          default:
            return JSON.stringify({ success: false, error: `Unknown AGNT auth operation: ${operation}` });
        }
        return JSON.stringify({ success: true, operation, result });
      } catch (error) {
        console.error(`AGNT auth operation '${operation}' failed:`, error);
        const errorMessage =
          error.response?.data?.message || error.response?.data?.error || error.message || 'An unknown error occurred with AGNT auth module.';
        const errorDetails = error.response?.data?.details || error.toString();
        return JSON.stringify({ success: false, error: `AGNT auth operation '${operation}' failed: ${errorMessage}`, details: errorDetails });
      }
    },
  },

  agnt_chat: {
    schema: {
      type: 'function',
      function: {
        name: 'agnt_chat',
        description:
          'Enables chatting with AGNT agents. Allows listing available agents, sending messages to agents, getting streaming responses, and retrieving agent information for chat context. User authentication is required. You can pass either the agent UUID or the agent name as agent_id — names are automatically resolved to IDs.',
        parameters: {
          type: 'object',
          properties: {
            operation: {
              type: 'string',
              enum: ['list_available_agents', 'get_agent_info', 'send_message', 'send_message_stream', 'get_suggestions'],
              description: 'The agent chat operation to perform.',
            },
            agent_id: {
              type: 'string',
              description:
                "The agent to interact with — can be the agent's UUID or display name. Required for 'get_agent_info', 'send_message', 'send_message_stream', and 'get_suggestions'.",
            },
            message: {
              type: 'string',
              description:
                "The message to send to the agent. Required for 'send_message' and 'send_message_stream'.",
            },
            history: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  role: { type: 'string', enum: ['user', 'assistant'] },
                  content: { type: 'string' },
                },
                required: ['role', 'content'],
              },
              description: "Optional conversation history for context. Array of message objects with 'role' and 'content' properties.",
              default: [],
            },
            provider: {
              type: 'string',
              description:
                "Optional LLM provider. Omit it to use the agent's configured provider, else the user's default.",
            },
            model: {
              type: 'string',
              description:
                "Optional LLM model. Omit it to use the agent's configured model, else the user's default.",
            },
            last_user_message: {
              type: 'string',
              description: "The last user message for generating contextual suggestions. Used with 'get_suggestions' operation.",
            },
            last_assistant_message: {
              type: 'string',
              description: "The last assistant message for generating contextual suggestions. Used with 'get_suggestions' operation.",
            },
          },
          required: ['operation'],
        },
      },
    },
    execute: async (
      { operation, agent_id: rawAgentId, message, history = [], provider, model, last_user_message = '', last_assistant_message = '' },
      authToken,
      context
    ) => {
      let agent_id = rawAgentId;
      console.log(`Tool call: agnt_chat with operation: ${operation}`);

      if (!authToken) {
        return JSON.stringify({ success: false, error: 'User authentication token is required for agent chat operations.' });
      }

      // Extract user ID from auth token
      // Supports multiple JWT field names: id, userId, user_id, sub (standard JWT)
      let userId = null;
      try {
        const token = authToken.replace('Bearer ', '');
        const payload = JSON.parse(Buffer.from(token.split('.')[1], 'base64').toString());
        userId = payload.id || payload.userId || payload.user_id || payload.sub || null;
      } catch (e) {
        console.error('Could not decode auth token for agnt_chat:', e);
        return JSON.stringify({ success: false, error: 'Invalid authentication token.' });
      }

      if (!userId) {
        return JSON.stringify({ success: false, error: 'Could not extract user ID from authentication token.' });
      }

      try {
        let result;
        const API_BASE_URL = `http://localhost:${process.env.PORT || 3333}/api`;

        // Resolve agent_id: if the LLM passed a name instead of a UUID, look it up via API
        if (agent_id && !agent_id.match(/^[0-9a-f]{8}-[0-9a-f]{4}-/i)) {
          try {
            const listResp = await fetch(`${API_BASE_URL}/agents`, {
              headers: { Authorization: authToken },
            });
            if (listResp.ok) {
              const listData = await listResp.json();
              const allAgents = listData.agents || [];
              const exactMatch = allAgents.find(
                (a) => a.name.toLowerCase() === agent_id.toLowerCase()
              );
              const partialMatch = !exactMatch && allAgents.find(
                (a) => a.name.toLowerCase().includes(agent_id.toLowerCase())
              );
              const match = exactMatch || partialMatch;
              if (match) {
                console.log(`[agnt_chat] Resolved agent name "${agent_id}" → ID "${match.id}" (${match.name})`);
                agent_id = match.id;
              } else {
                console.warn(`[agnt_chat] No agent found matching name "${agent_id}". Available: ${allAgents.map(a => a.name).join(', ')}`);
              }
            }
          } catch (e) {
            console.warn(`[agnt_chat] Failed to resolve agent name "${agent_id}":`, e.message);
          }
        }

        switch (operation) {
          case 'list_available_agents':
            try {
              const response = await fetch(`${API_BASE_URL}/agents`, {
                headers: { Authorization: authToken },
              });

              if (!response.ok) {
                const errorText = await response.text();
                return JSON.stringify({ success: false, error: `Failed to fetch agents: ${response.statusText}`, details: errorText });
              }

              const data = await response.json();
              const agents = data.agents || [];

              // Return simplified agent info suitable for chat selection
              result = agents.map((agent) => ({
                id: agent.id,
                name: agent.name,
                description: agent.description,
                status: agent.status,
                icon: agent.icon,
                category: agent.category,
                provider: agent.provider,
                model: agent.model,
                assignedTools: agent.assignedTools?.length || 0,
                lastActive: agent.lastActive,
              }));
            } catch (error) {
              return JSON.stringify({ success: false, error: `Failed to list agents: ${error.message}` });
            }
            break;

          case 'get_agent_info':
            if (!agent_id) {
              return JSON.stringify({ success: false, error: "agent_id is required for 'get_agent_info'." });
            }

            try {
              const response = await fetch(`${API_BASE_URL}/agents/${agent_id}`, {
                headers: { Authorization: authToken },
              });

              if (!response.ok) {
                if (response.status === 404) {
                  return JSON.stringify({ success: false, error: 'Agent not found.' });
                } else if (response.status === 403) {
                  return JSON.stringify({ success: false, error: 'You do not have permission to access this agent.' });
                }
                const errorText = await response.text();
                return JSON.stringify({ success: false, error: `Failed to fetch agent info: ${response.statusText}`, details: errorText });
              }

              result = await response.json();
            } catch (error) {
              return JSON.stringify({ success: false, error: `Failed to get agent info: ${error.message}` });
            }
            break;

          case 'send_message':
            if (!agent_id) {
              return JSON.stringify({ success: false, error: "agent_id is required for 'send_message'." });
            }
            if (!message) {
              return JSON.stringify({ success: false, error: "message is required for 'send_message'." });
            }

            // Priority order: 1) Tool parameters, 2) Agent settings, 3) User settings, 4) Hardcoded defaults
            let finalProvider = provider;
            let finalModel = model;

            // Step 1: If not provided in tool call, try to get from agent configuration
            if (!finalProvider || !finalModel) {
              try {
                const agentResponse = await fetch(`${API_BASE_URL}/agents/${agent_id}`, {
                  headers: { Authorization: authToken },
                });

                if (agentResponse.ok) {
                  const agentData = await agentResponse.json();
                  console.log(`Agent data for ${agent_id}:`, { provider: agentData.provider, model: agentData.model });

                  // Use agent's provider/model if not already set and agent has valid values
                  if (!finalProvider && agentData.provider && agentData.provider.trim() !== '') {
                    finalProvider = agentData.provider.trim();
                    console.log(`Using agent's provider: ${finalProvider}`);
                  }
                  if (!finalModel && agentData.model && agentData.model.trim() !== '') {
                    finalModel = agentData.model.trim();
                    console.log(`Using agent's model: ${finalModel}`);
                  }
                } else {
                  console.warn(`Failed to fetch agent ${agent_id}: ${agentResponse.status} ${agentResponse.statusText}`);
                }
              } catch (agentFetchError) {
                console.warn(`Could not fetch agent configuration for ${agent_id}:`, agentFetchError.message);
              }
            }

            // Step 2: If still no provider/model, try to get user's default settings
            if (!finalProvider || !finalModel) {
              try {
                const userSettingsResponse = await fetch(`${API_BASE_URL}/users/settings`, {
                  headers: { Authorization: authToken },
                });

                if (userSettingsResponse.ok) {
                  const userSettings = await userSettingsResponse.json();
                  console.log(`User default settings:`, { provider: userSettings.selectedProvider, model: userSettings.selectedModel });

                  // Use user's provider/model if not already set and user has valid values
                  if (!finalProvider && userSettings.selectedProvider && userSettings.selectedProvider.trim() !== '') {
                    finalProvider = userSettings.selectedProvider.trim();
                    console.log(`Using user's default provider: ${finalProvider}`);
                  }
                  if (!finalModel && userSettings.selectedModel && userSettings.selectedModel.trim() !== '') {
                    finalModel = userSettings.selectedModel.trim();
                    console.log(`Using user's default model: ${finalModel}`);
                  }
                } else {
                  console.warn(`Failed to fetch user settings: ${userSettingsResponse.status} ${userSettingsResponse.statusText}`);
                }
              } catch (userSettingsError) {
                console.warn(`Could not fetch user default settings:`, userSettingsError.message);
              }
            }

            // Step 3: still incomplete -> the account's fallback chain. No vendor
            // is ever assumed; with nothing configured the tool says so.
            if (!finalProvider || !finalModel) {
              try {
                ({ provider: finalProvider, model: finalModel } = await resolveAccountAi(userId, { provider: finalProvider, model: finalModel }));
              } catch (resolveError) {
                return JSON.stringify({ success: false, error: resolveError.message });
              }
            }

            console.log(`Final provider/model for ${agent_id}: provider=${finalProvider}, model=${finalModel}`);

            try {
              const requestBody = {
                messages: [...history, { role: 'user', content: message }],
                provider: finalProvider,
                model: finalModel,
                // finalProvider/finalModel were RESOLVED above — from the agent's
                // own config, then the user's defaults, then the fallback chain.
                // None of those is the user asking to change their account default.
                //
                // But the orchestrator's write-back guard only asks whether the
                // REQUEST named a pair (requestHasPin), and this request does.
                // So a tool-initiated turn looked exactly like a deliberate pin
                // and rewrote default_provider to whichever agent last spoke —
                // measured live: chatting to an Anthropic-pinned agent moved the
                // account default to Anthropic / claude-sonnet-4-5-20250929.
                //
                // A dispatch nobody asked to be permanent is turn-scoped.
                persistDefault: false,
              };

              const response = await fetch(`${API_BASE_URL}/agents/${agent_id}/chat`, {
                method: 'POST',
                headers: {
                  Authorization: authToken,
                  'Content-Type': 'application/json',
                },
                body: JSON.stringify(requestBody),
              });

              if (!response.ok) {
                const errorText = await response.text();
                return JSON.stringify({ success: false, error: `Agent chat failed: ${response.statusText}`, details: errorText });
              }

              // The chat endpoint returns an SSE stream — read it and collect the full response
              const sseText = await response.text();
              let fullContent = '';
              const toolResults = [];
              for (const block of sseText.split('\n\n')) {
                if (!block.startsWith('event: ')) continue;
                const newlineIdx = block.indexOf('\n');
                const eventName = block.substring(7, newlineIdx).trim();
                const dataStr = block.substring(newlineIdx + 6); // skip "\ndata:"
                try {
                  const data = JSON.parse(dataStr);
                  if (eventName === 'content_delta' && data.delta) {
                    fullContent += data.delta;
                  } else if (eventName === 'final_content' && data.content) {
                    fullContent = data.content;
                  } else if (eventName === 'tool_end' && data.toolCall) {
                    toolResults.push({ name: data.toolCall.name, result: data.toolCall.result });
                  }
                } catch { /* skip unparseable lines */ }
              }
              result = { response: fullContent || '(no response)', toolResults: toolResults.length > 0 ? toolResults : undefined };
            } catch (error) {
              return JSON.stringify({ success: false, error: `Failed to send message to agent: ${error.message}` });
            }
            break;

          case 'send_message_stream':
            if (!agent_id) {
              return JSON.stringify({ success: false, error: "agent_id is required for 'send_message_stream'." });
            }
            if (!message) {
              return JSON.stringify({ success: false, error: "message is required for 'send_message_stream'." });
            }

            // Get agent configuration to use as defaults for provider/model
            let streamAgentProvider = provider;
            let streamAgentModel = model;

            if (!provider || !model) {
              try {
                const agentResponse = await fetch(`${API_BASE_URL}/agents/${agent_id}`, {
                  headers: { Authorization: authToken },
                });

                if (agentResponse.ok) {
                  const agentData = await agentResponse.json();
                  console.log(`Stream - Agent data for ${agent_id}:`, { provider: agentData.provider, model: agentData.model });

                  if (!streamAgentProvider && agentData.provider) {
                    streamAgentProvider = agentData.provider;
                    console.log(`Stream - Using agent's provider: ${streamAgentProvider}`);
                  }
                  if (!streamAgentModel && agentData.model) {
                    streamAgentModel = agentData.model;
                    console.log(`Stream - Using agent's model: ${streamAgentModel}`);
                  }
                } else {
                  console.warn(`Stream - Failed to fetch agent ${agent_id}: ${agentResponse.status} ${agentResponse.statusText}`);
                }
              } catch (agentFetchError) {
                console.warn(`Could not fetch agent configuration for ${agent_id}:`, agentFetchError.message);
              }
            }

            // If still no provider/model, try to get user's default settings
            if (!streamAgentProvider || !streamAgentModel) {
              try {
                const userSettingsResponse = await fetch(`${API_BASE_URL}/users/settings`, {
                  headers: { Authorization: authToken },
                });

                if (userSettingsResponse.ok) {
                  const userSettings = await userSettingsResponse.json();
                  console.log(`Stream - User default settings:`, { provider: userSettings.selectedProvider, model: userSettings.selectedModel });

                  if (!streamAgentProvider && userSettings.selectedProvider) {
                    streamAgentProvider = userSettings.selectedProvider.toLowerCase();
                    console.log(`Stream - Using user's default provider: ${streamAgentProvider}`);
                  }
                  if (!streamAgentModel && userSettings.selectedModel) {
                    streamAgentModel = userSettings.selectedModel;
                    console.log(`Stream - Using user's default model: ${streamAgentModel}`);
                  }
                } else {
                  console.warn(`Stream - Failed to fetch user settings: ${userSettingsResponse.status} ${userSettingsResponse.statusText}`);
                }
              } catch (userSettingsError) {
                console.warn(`Stream - Could not fetch user default settings:`, userSettingsError.message);
              }
            }

            console.log(`Stream - Final provider/model for ${agent_id}: provider=${streamAgentProvider}, model=${streamAgentModel}`);

            // Still incomplete -> the account's fallback chain, else a clear error.
            if (!streamAgentProvider || !streamAgentModel) {
              try {
                ({ provider: streamAgentProvider, model: streamAgentModel } = await resolveAccountAi(userId, { provider: streamAgentProvider, model: streamAgentModel }));
              } catch (resolveError) {
                return JSON.stringify({ success: false, error: resolveError.message });
              }
            }

            try {
              const requestBody = {
                message: message,
                history: history,
                provider: streamAgentProvider,
                model: streamAgentModel,
                // Same resolution ladder, same rule as send_message above: this
                // pair is resolved on the caller's behalf, so it must not be
                // persisted as the account default.
                persistDefault: false,
              };

              const response = await fetch(`${API_BASE_URL}/agents/${agent_id}/chat-stream`, {
                method: 'POST',
                headers: {
                  Authorization: authToken,
                  'Content-Type': 'application/json',
                },
                body: JSON.stringify(requestBody),
              });

              if (!response.ok) {
                const errorText = await response.text();
                return JSON.stringify({ success: false, error: `Agent stream chat failed: ${response.statusText}`, details: errorText });
              }

              // For streaming responses, we'll collect the stream and return the final result
              // Note: This is a simplified approach. In a real implementation, you might want to
              // handle streaming differently depending on the use case.
              let streamResult = '';
              const reader = response.body.getReader();
              const decoder = new TextDecoder();

              try {
                while (true) {
                  const { done, value } = await reader.read();
                  if (done) break;

                  const chunk = decoder.decode(value);
                  const lines = chunk.split('\n');

                  for (const line of lines) {
                    if (line.startsWith('data: ')) {
                      try {
                        const data = JSON.parse(line.slice(6));
                        if (data.content) {
                          streamResult += data.content;
                        }
                      } catch (e) {
                        // Ignore parsing errors for individual chunks
                      }
                    }
                  }
                }
              } finally {
                reader.releaseLock();
              }

              result = {
                role: 'assistant',
                content: streamResult,
                streaming: true,
              };
            } catch (error) {
              return JSON.stringify({ success: false, error: `Failed to send streaming message to agent: ${error.message}` });
            }
            break;

          case 'get_suggestions':
            if (!agent_id) {
              return JSON.stringify({ success: false, error: "agent_id is required for 'get_suggestions'." });
            }

            try {
              const requestBody = {
                history: history,
                lastUserMessage: last_user_message,
                lastAssistantMessage: last_assistant_message,
              };

              const response = await fetch(`${API_BASE_URL}/agents/${agent_id}/suggestions`, {
                method: 'POST',
                headers: {
                  Authorization: authToken,
                  'Content-Type': 'application/json',
                },
                body: JSON.stringify(requestBody),
              });

              if (!response.ok) {
                const errorText = await response.text();
                return JSON.stringify({ success: false, error: `Failed to get agent suggestions: ${response.statusText}`, details: errorText });
              }

              result = await response.json();
            } catch (error) {
              return JSON.stringify({ success: false, error: `Failed to get agent suggestions: ${error.message}` });
            }
            break;

          default:
            return JSON.stringify({ success: false, error: `Unknown agnt_chat operation: ${operation}` });
        }

        return JSON.stringify({ success: true, operation, result });
      } catch (error) {
        console.error(`AGNT chat operation '${operation}' failed:`, error);
        const errorMessage = error.message || 'An unknown error occurred with AGNT chat.';
        return JSON.stringify({ success: false, error: `AGNT chat operation '${operation}' failed: ${errorMessage}`, details: error.toString() });
      }
    },
  }
};
