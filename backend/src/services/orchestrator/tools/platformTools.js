import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';
import fetch from 'node-fetch';
import AGNT from '../../../libs/agnt2.js';
import { runCustomTool, isCustomToolSuccess, toToolSchema } from '../customToolRunner.js';
import { createLlmClient } from '../../ai/LlmService.js';
import { createLlmAdapter } from '../llmAdapters.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.resolve(path.dirname(__filename), '..');


/**
 * Decide WHICH image `analyze_image` should analyze.
 *
 * Precedence is deliberate: an explicit, *resolvable* `image` argument (a data
 * URI or a real filesystem path) beats an image the user uploaded in chat. An
 * agent working with files on disk must be able to analyze them during a turn
 * that also happens to carry an upload.
 *
 * Anything NOT resolvable as an image reference - a placeholder like "the
 * uploaded image", an empty string - falls through to the upload. That preserves
 * the common case where the user attaches a photo and the model has no genuine
 * path to pass.
 *
 * Regression this guards against: uploads used to be checked FIRST and
 * unconditionally, so a valid file path was silently discarded whenever an
 * upload existed. The caller got a confident analysis of the wrong picture with
 * nothing in the response indicating a substitution had happened. That is why
 * every success path also returns `source`.
 *
 * Pure apart from the injected `readFile`, so the precedence rules can be unit
 * tested without touching the LLM path.
 *
 * @param {object}   opts
 * @param {string}  [opts.image]       Caller-supplied path, data URI, or placeholder.
 * @param {number}  [opts.imageIndex]  Which upload to use when falling through.
 * @param {Array}   [opts.uploads]     context.imageData entries.
 * @param {Function}[opts.readFile]    Injected for tests.
 * @returns {Promise<{ok: true, imageData: string, source: string}
 *                 | {ok: false, error: string, path?: string, hint?: string}>}
 */
/**
 * Start a workflow. One that is already running (or listening for its trigger) answers 409
 * ALREADY_ACTIVE: that is the current state, not a failure, and is reported as such rather than as
 * "Request failed with status code 409" (bravo, 2026-10-31: Dice Roll, running on its timer).
 */
export async function startWorkflow(workflows, workflowId) {
  try {
    return await workflows.activate(workflowId);
  } catch (error) {
    if (error.response?.status === 409 && error.response?.data?.code === 'ALREADY_ACTIVE') {
      return { alreadyActive: true, workflowId, message: 'The workflow is already running (or listening for its trigger), so nothing new was started. Stop it first to restart it.' };
    }
    throw error;
  }
}

export const platformTools = {

  agnt_workflows: {
    schema: {
      type: 'function',
      function: {
        name: 'agnt_workflows',
        description:
          'Manages AGNT workflows. Allows generating workflow definitions, creating, listing, activating, deactivating, retrieving status, triggering workflows, deleting workflows, and fetching execution details or outputs. Requires AGNT_API_KEY to be set in environment variables. After finishing a task the user will likely repeat, offer once, in one line, to save it as a workflow.',
        parameters: {
          type: 'object',
          properties: {
            operation: {
              type: 'string',
              enum: [
                'generate_workflow_definition',
                'create_workflow',
                'list_workflows',
                'get_workflow_details',
                'activate_workflow',
                'deactivate_workflow',
                'get_workflow_status',
                'trigger_workflow',
                'delete_workflow',
                'get_workflow_executions',
                'get_execution_logs',
                'get_latest_workflow_output',
              ],
              description: 'The AGNT workflow operation to perform.',
            },
            workflow_description: {
              type: 'string',
              description: "A natural language description of what the workflow should do. Used for 'generate_workflow_definition'.",
            },
            available_tool_ids: {
              type: 'array',
              items: { type: 'string' },
              description:
                "Optional. An array of tool type IDs (e.g., 'execute_javascript_code', 'web_search') that can be used by the generated AGNT workflow. Used for 'generate_workflow_definition'.",
            },
            workflow_definition: {
              type: 'string',
              description:
                "A JSON string representing the workflow definition. Used for 'create_workflow'. The definition should be a complete AGNT workflow JSON object.",
            },
            workflow_id: {
              type: 'string',
              description:
                "The ID of the AGNT workflow. Required for operations like 'activate_workflow', 'deactivate_workflow', 'get_workflow_status', 'trigger_workflow', 'get_workflow_details', 'get_workflow_executions', 'get_latest_workflow_output'.",
            },
            trigger_data: {
              type: 'object',
              description: "An object containing data to trigger a workflow with. Used for 'trigger_workflow'.",
            },
            execution_id: {
              type: 'string',
              description: "The ID of the AGNT workflow execution. Required for 'get_execution_logs'.",
            },
          },
          required: ['operation'],
        },
      },
    },
    execute: async (
      { operation, workflow_description, available_tool_ids, workflow_definition, workflow_id, trigger_data, execution_id },
      authToken,
      context
    ) => {
      console.log(`Tool call: agnt_workflows with operation: ${operation}`);

      if (!authToken) {
        return JSON.stringify({ success: false, error: 'User authentication token is required for AGNT workflow operations.' });
      }

      let userApiKey = authToken;
      if (authToken.toLowerCase().startsWith('bearer ')) {
        userApiKey = authToken.substring(7);
      }
      // The conversation's provider/model. When absent the request names none
      // and the server resolves the account default; never a vendor guess.
      const agnt = new AGNT(
        userApiKey,
        undefined,                    // baseURL — keep default
        context?.provider || null,
        context?.model || null,
      );

      try {
        let result;
        switch (operation) {
          case 'generate_workflow_definition':
            if (!workflow_description) {
              return JSON.stringify({ success: false, error: "workflow_description is required for 'generate_workflow_definition'." });
            }

            let allToolsFromLibrary = [];
            try {
              const toolLibraryPath = path.join(__dirname, '../../tools/toolLibrary.json');
              const rawToolLibrary = await fs.readFile(toolLibraryPath, 'utf-8');
              const toolLibraryData = JSON.parse(rawToolLibrary);

              for (const category in toolLibraryData) {
                if (Array.isArray(toolLibraryData[category])) {
                  allToolsFromLibrary.push(...toolLibraryData[category]);
                }
              }
            } catch (err) {
              console.error('Failed to load or parse toolLibrary.json:', err);
              return JSON.stringify({ success: false, error: 'Failed to load internal tool library for workflow generation.' });
            }

            let toolsForAgntWorkflow = allToolsFromLibrary;
            if (available_tool_ids && available_tool_ids.length > 0) {
              const toolIdSet = new Set(available_tool_ids);
              toolsForAgntWorkflow = allToolsFromLibrary.filter((tool) => toolIdSet.has(tool.type));

              if (toolsForAgntWorkflow.length === 0 && available_tool_ids.length > 0) {
                console.warn(
                  `AGNT Workflow: available_tool_ids provided (${available_tool_ids.join(
                    ', '
                  )}), but no matching tools found in toolLibrary.json. The AI will be informed that no specific tools from this list are available.`
                );
              } else if (toolsForAgntWorkflow.length < available_tool_ids.length) {
                const foundIds = new Set(toolsForAgntWorkflow.map((t) => t.type));
                const missingIds = available_tool_ids.filter((id) => !foundIds.has(id));
                console.warn(
                  `AGNT Workflow: Some specified available_tool_ids not found in toolLibrary.json: ${missingIds.join(
                    ', '
                  )}. Only found tools will be passed.`
                );
              }
            }

            const workflowElements = {
              overview: workflow_description,
              availableTools: toolsForAgntWorkflow, // Pass the array of full tool schema objects
              customTools: [], // Placeholder for future enhancement if needed
              relevantWorkflows: [], // Placeholder for future enhancement if needed
            };
            result = await agnt.workflows.generate(workflowElements);
            break;

          case 'create_workflow':
            if (!workflow_definition) {
              return JSON.stringify({ success: false, error: "workflow_definition (JSON string) is required for 'create_workflow'." });
            }
            try {
              const parsedDefinition = JSON.parse(workflow_definition);
              result = await agnt.workflows.create(parsedDefinition); // create expects the parsed object
            } catch (e) {
              return JSON.stringify({ success: false, error: `Invalid JSON in workflow_definition: ${e.message}` });
            }
            break;

          case 'list_workflows':
            result = await agnt.workflows.list();
            break;

          case 'get_workflow_details':
            if (!workflow_id) {
              return JSON.stringify({ success: false, error: "workflow_id is required for 'get_workflow_details'." });
            }
            result = await agnt.workflows.get(workflow_id);
            break;

          case 'activate_workflow':
            if (!workflow_id) {
              return JSON.stringify({ success: false, error: "workflow_id is required for 'activate_workflow'." });
            }
            result = await startWorkflow(agnt.workflows, workflow_id);
            break;

          case 'deactivate_workflow':
            if (!workflow_id) {
              return JSON.stringify({ success: false, error: "workflow_id is required for 'deactivate_workflow'." });
            }
            result = await agnt.workflows.deactivate(workflow_id);
            break;

          case 'get_workflow_status':
            if (!workflow_id) {
              return JSON.stringify({ success: false, error: "workflow_id is required for 'get_workflow_status'." });
            }
            result = await agnt.workflows.fetchState(workflow_id);
            break;

          case 'trigger_workflow':
            if (!workflow_id) {
              return JSON.stringify({ success: false, error: "workflow_id is required for 'trigger_workflow'." });
            }
            // There is no REST route to inject trigger_data into a trigger node.
            // "Triggering" a workflow == activating it: fire-on-start trigger nodes
            // run immediately; listening triggers begin waiting for real events.
            // (The old agnt.workflows.trigger() posted to /workflows/:id/trigger,
            // a route that does not exist and always 404'd.)
            {
              const activation = await startWorkflow(agnt.workflows, workflow_id);
              result = {
                ...activation,
                note:
                  'Workflow activated (started). trigger_data is NOT delivered to trigger nodes — no REST route supports manual trigger-data injection. This is equivalent to activate_workflow.',
              };
            }
            break;

          case 'delete_workflow':
            if (!workflow_id) {
              return JSON.stringify({ success: false, error: "workflow_id is required for 'delete_workflow'." });
            }
            await agnt.workflows.delete(workflow_id);
            result = { message: `Workflow ${workflow_id} deleted successfully.` }; // Or the SDK might return something specific
            break;

          case 'get_workflow_executions':
            if (!workflow_id) {
              return JSON.stringify({ success: false, error: "workflow_id is required for 'get_workflow_executions'." });
            }
            // agnt.executions.listForWorkflow() hit /executions/workflow/:id, a
            // route that does not exist. List all executions and filter locally.
            {
              const allExecutions = await agnt.executions.list();
              const rows = Array.isArray(allExecutions) ? allExecutions : (allExecutions?.executions || []);
              result = rows.filter((e) => e.workflowId === workflow_id || e.workflow_id === workflow_id);
            }
            break;

          case 'get_execution_logs':
            if (!execution_id) {
              return JSON.stringify({ success: false, error: "execution_id is required for 'get_execution_logs'." });
            }
            result = await agnt.executions.getLogs(execution_id);
            break;

          case 'get_latest_workflow_output':
            if (!workflow_id) {
              return JSON.stringify({ success: false, error: "workflow_id is required for 'get_latest_workflow_output'." });
            }
            // agnt.contentOutputs.getLatestForWorkflow() hit
            // /content-outputs/workflow/:id/latest, a route that does not exist.
            // Use the working list route and pick the most recent output.
            {
              const outputs = await agnt.contentOutputs.listForWorkflow(workflow_id);
              const rows = Array.isArray(outputs)
                ? outputs
                : (outputs?.contentOutputs || outputs?.outputs || []);
              const sorted = [...rows].sort((a, b) => {
                const ta = new Date(a.updated_at || a.created_at || 0).getTime();
                const tb = new Date(b.updated_at || b.created_at || 0).getTime();
                return tb - ta;
              });
              result = sorted[0] || null;
            }
            break;

          default:
            return JSON.stringify({ success: false, error: `Unknown AGNT workflow operation: ${operation}` });
        }
        return JSON.stringify({ success: true, operation, result });
      } catch (error) {
        console.error(`AGNT workflow tool operation '${operation}' failed:`, error);
        // AGNT SDK methods might throw errors with response data. Dig into the
        // response body so the LLM sees the real cause (e.g. upstream provider
        // billing errors, rate limits, validation failures) instead of a
        // meaningless "Request failed with status code 500".
        const extractErrorMessage = (err) => {
          const data = err?.response?.data;
          if (data) {
            if (typeof data === 'string') return data;
            if (typeof data.error === 'string') return data.error;
            if (typeof data.error?.message === 'string') return data.error.message;
            if (typeof data.message === 'string') return data.message;
          }
          return err?.message || 'An unknown error occurred';
        };
        const errorMessage = extractErrorMessage(error);
        const upstreamType = error?.response?.data?.type;
        const upstreamStatus = error?.response?.status;
        return JSON.stringify({
          success: false,
          error: `AGNT operation '${operation}' failed: ${errorMessage}`,
          upstream_status: upstreamStatus,
          upstream_type: upstreamType,
          details: error.toString(),
        });
      }
    },
  },

  agnt_tools: {
    schema: {
      type: 'function',
      function: {
        name: 'agnt_tools',
        description:
          'Manages AGNT custom tools. Allows generating tool templates, creating, listing, retrieving details, updating, and deleting custom tools. Requires AGNT_API_KEY to be set in environment variables.',
        parameters: {
          type: 'object',
          properties: {
            operation: {
              type: 'string',
              enum: ['generate_tool_template', 'create_tool', 'list_tools', 'get_tool_details', 'update_tool', 'delete_tool'],
              description: 'The AGNT custom tool operation to perform.',
            },
            tool_description: {
              type: 'string',
              description: "A natural language description of what the custom tool should do. Used for 'generate_tool_template'.",
            },
            tool_definition: {
              type: 'string', // JSON string
              description:
                "A JSON string representing the tool definition. Used for 'create_tool' and 'update_tool'. This should be the complete tool object.",
            },
            tool_id: {
              type: 'string',
              description: "The ID of the AGNT custom tool. Required for 'get_tool_details', 'update_tool', and 'delete_tool'.",
            },
          },
          required: ['operation'],
        },
      },
    },
    execute: async ({ operation, tool_description, tool_definition, tool_id }, authToken, context) => {
      console.log(`Tool call: agnt_tools with operation: ${operation}`);

      if (!authToken) {
        return JSON.stringify({ success: false, error: 'User authentication token is required for AGNT tool operations.' });
      }

      let userApiKey = authToken;
      if (authToken.toLowerCase().startsWith('bearer ')) {
        userApiKey = authToken.substring(7);
      }
      const agnt = new AGNT(
        userApiKey,
        undefined,
        context?.provider || null,
        context?.model || null,
      );

      try {
        let result;
        switch (operation) {
          case 'generate_tool_template':
            if (!tool_description) {
              return JSON.stringify({ success: false, error: "tool_description is required for 'generate_tool_template'." });
            }
            // The agnt.tools.generateTool in agnt2.js returns { template: toolTemplate, rawResponse: response }
            const generationResult = await agnt.tools.generateTool(tool_description);
            result = generationResult.template; // Return only the toolTemplate
            break;

          case 'create_tool':
            if (!tool_definition) {
              return JSON.stringify({ success: false, error: "tool_definition (JSON string) is required for 'create_tool'." });
            }
            {
              // Parse and save separately: a server error used to be reported as "Invalid JSON".
              let parsedDefinition;
              try { parsedDefinition = typeof tool_definition === 'string' ? JSON.parse(tool_definition) : tool_definition; }
              catch (e) { return JSON.stringify({ success: false, error: `Invalid JSON in tool_definition: ${e.message}` }); }
              try { result = await agnt.tools.create(parsedDefinition); }
              catch (e) { return JSON.stringify({ success: false, error: `Saving the tool failed: ${e.response?.data?.error || e.message}` }); }
            }
            break;

          case 'list_tools':
            result = await agnt.tools.list();
            break;

          case 'get_tool_details':
            if (!tool_id) {
              return JSON.stringify({ success: false, error: "tool_id is required for 'get_tool_details'." });
            }
            result = await agnt.tools.get(tool_id);
            break;

          case 'update_tool':
            if (!tool_id) {
              return JSON.stringify({ success: false, error: "tool_id is required for 'update_tool'." });
            }
            if (!tool_definition) {
              return JSON.stringify({ success: false, error: "tool_definition (JSON string) is required for 'update_tool'." });
            }
            {
              let parsedUpdateDefinition;
              try { parsedUpdateDefinition = typeof tool_definition === 'string' ? JSON.parse(tool_definition) : tool_definition; }
              catch (e) { return JSON.stringify({ success: false, error: `Invalid JSON in tool_definition for update: ${e.message}` }); }
              try { result = await agnt.tools.update(tool_id, parsedUpdateDefinition); }
              catch (e) {
              return JSON.stringify({ success: false, error: `Updating the tool failed: ${e.response?.data?.error || e.message}` });
              }
            }
            break;

          case 'delete_tool':
            if (!tool_id) {
              return JSON.stringify({ success: false, error: "tool_id is required for 'delete_tool'." });
            }
            await agnt.tools.delete(tool_id); // delete method in BaseModule doesn't return anything
            result = { message: `Custom tool ${tool_id} deleted successfully.` };
            break;

          default:
            return JSON.stringify({ success: false, error: `Unknown AGNT tool operation: ${operation}` });
        }
        return JSON.stringify({ success: true, operation, result });
      } catch (error) {
        console.error(`AGNT tool operation '${operation}' failed:`, error);
        const errorMessage = error.response?.data?.message || error.message || 'An unknown error occurred with AGNT tools module.';
        return JSON.stringify({ success: false, error: `AGNT tool operation '${operation}' failed: ${errorMessage}`, details: error.toString() });
      }
    },
  },

  execute_custom_agnt_tool: {
    schema: {
      type: 'function',
      function: {
        name: 'execute_custom_agnt_tool',
        description:
          'Executes a previously defined custom AGNT tool by its ID, using the provided input parameters. Custom tools are typically prompt-based and created via the ToolForge or AGNT tools API.',
        parameters: {
          type: 'object',
          properties: {
            tool_id: {
              type: 'string',
              description: 'The ID of the custom AGNT tool to execute.',
            },
            input_parameters: {
              type: 'object',
              description:
                "An object containing key-value pairs for the input fields defined in the custom tool. For example, if the tool has fields 'topic' and 'tone', this would be {'topic': 'AI', 'tone': 'formal'}.",
              additionalProperties: true, // Allows any properties
            },
          },
          required: ['tool_id', 'input_parameters'],
        },
      },
    },
    execute: async ({ tool_id, input_parameters }, authToken, context) => {
      console.log(`Tool call: execute_custom_agnt_tool with tool_id: "${tool_id}", parameters:`, input_parameters);
      if (!tool_id) {
        return JSON.stringify({ success: false, error: 'tool_id is required.' });
      }

      try {
        const toolDefinitionUrl = `http://localhost:${process.env.PORT || 3333}/api/custom-tools/${tool_id}`;
        const fetchOptions = {};
        if (authToken) {
          fetchOptions.headers = { Authorization: authToken };
        } else {
          console.warn(`execute_custom_agnt_tool: No authToken provided for fetching tool ${tool_id}. Endpoint might require auth.`);
        }

        const response = await fetch(toolDefinitionUrl, fetchOptions);

        if (!response.ok) {
          const errorText = await response.text();
          let detailError = errorText;
          try {
            const jsonError = JSON.parse(errorText);
            detailError = jsonError.error || errorText;
          } catch (e) {
            /* ignore if not json */
          }
          console.error(`Failed to fetch custom tool ${tool_id}: ${response.status} - ${detailError}`);
          return JSON.stringify({
            success: false,
            error: `Custom tool with ID '${tool_id}' not found or error fetching: ${response.statusText}. Detail: ${detailError}`,
          });
        }

        const tool = await response.json();

        // A code tool (CODE_JS / CODE_PYTHON) has no prompt: run it through the one Tool Forge executor, which
        // runs its code via execute-javascript / execute-python (the kernel tool sandbox on a hosted instance).
        // This path only knew AI tools and refused every code tool for a missing 'parameters.instructions'.
        if (tool && tool.base && String(tool.base).toUpperCase() !== 'AI') {
          const output = await runCustomTool(tool, input_parameters || {}, context?.userId);
          return JSON.stringify({ success: isCustomToolSuccess(output), tool_id, result: output });
        }

        if (!tool || !tool.parameters || !tool.parameters.instructions) {
          console.error(`Invalid tool definition for ${tool_id}:`, tool);
          return JSON.stringify({
            success: false,
            error: `Invalid or incomplete definition for custom tool ID '${tool_id}'. Missing 'parameters.instructions'.`,
          });
        }

        let promptTemplate = tool.parameters.instructions;

        for (const key in input_parameters) {
          const regex = new RegExp(`{{${key}}}`, 'g');
          promptTemplate = promptTemplate.replace(regex, input_parameters[key]);
        }

        const unsubstitutedMatch = promptTemplate.match(/{{(.*?)}}/);
        if (unsubstitutedMatch) {
          console.warn(
            `Warning: Unsubstituted placeholder found in prompt for tool ${tool_id}: ${unsubstitutedMatch[0]}. Parameters provided:`,
            input_parameters
          );
        }

        // Resolve provider/model: tool's own setting → conversation's resolved provider/model.
        // The previous version called openai.chat.completions.create on whatever client was
        // stuffed into context.openai by the orchestrator — for openai-codex users that was
        // the Codex OAuth client pointed at chatgpt.com/backend-api/codex, which does not
        // expose /chat/completions and rejects the call.
        const provider = tool.parameters.provider || context?.normalizedProvider || context?.provider;
        const model = tool.parameters.model || context?.model;
        if (!provider || !model) {
          return JSON.stringify({
            success: false,
            tool_id,
            error: 'No provider/model available for custom tool execution. Configure tool.parameters.{provider,model} or ensure the conversation has a resolved provider/model.',
          });
        }

        const llmClient = await createLlmClient(provider, context?.userId, { conversationId: context?.conversationId });
        const adapter = await createLlmAdapter(provider, llmClient, model);
        const { responseMessage } = await adapter.call(
          [{ role: 'user', content: promptTemplate }],
          [],
        );

        let output;
        if (typeof responseMessage?.content === 'string') {
          output = responseMessage.content;
        } else if (Array.isArray(responseMessage?.content)) {
          output = responseMessage.content
            .filter((b) => b && (b.type === 'text' || typeof b.text === 'string'))
            .map((b) => b.text || '')
            .join('');
        } else {
          output = '';
        }
        return JSON.stringify({ success: true, tool_id: tool_id, output });
      } catch (error) {
        console.error(`Error executing custom AGNT tool ${tool_id}:`, error);
        return JSON.stringify({ success: false, tool_id: tool_id, error: `Execution failed: ${error.message}` });
      }
    },
  },

  agnt_goals: {
    schema: {
      type: 'function',
      function: {
        name: 'agnt_goals',
        description:
          'Manages user goals. Allows creating new goals, listing all goals, retrieving specific goal details and status, executing, pausing, resuming, and deleting goals. Requires user authentication.',
        parameters: {
          type: 'object',
          properties: {
            operation: {
              type: 'string',
              enum: [
                'create_goal',
                'create_and_run_goal',
                'execute_goal_autonomous',
                'list_all_goals',
                'get_goal_details',
                'get_goal_status',
                'execute_goal_action',
                'pause_goal_action',
                'resume_goal_action',
                'delete_goal_action',
              ],
              description: 'The goal management operation to perform. Use "create_and_run_goal" when the user wants to optimize, research, or iterate on something autonomously — it creates the goal AND immediately launches an autonomous execution loop. Use "execute_goal_autonomous" to launch autonomous mode on an existing goal.',
            },
            goal_id: {
              type: 'string',
              description:
                "The ID of the goal. Required for operations like 'get_goal_details', 'execute_goal_action', 'pause_goal_action', 'resume_goal_action', 'delete_goal_action'.",
            },
            title: {
              type: 'string',
              description: "The title of the goal. Required for 'create_goal'.",
            },
            description: {
              type: 'string',
              description: "The description of the goal. Optional for 'create_goal'.",
            },
            priority: {
              type: 'string',
              enum: ['low', 'medium', 'high'],
              description: "The priority of the goal. Optional for 'create_goal', defaults to 'medium'.",
            },
            success_criteria: {
              type: 'object',
              description:
                'An object representing the success criteria for \'create_goal\'. For example: {"metric": "task completion", "target": "100%"}. This object will be stored with the goal.',
              additionalProperties: true,
            },
            max_iterations: {
              type: 'number',
              description: "Maximum number of autonomous iterations for 'create_and_run_goal' or 'execute_goal_autonomous'. Default: 20.",
            },
          },
          required: ['operation'],
        },
      },
    },
    execute: async (args, authToken) => {
      const { operation, goal_id, title, description, priority, success_criteria } = args;
      console.log(`Tool call: agnt_goals with operation: ${operation}, args:`, args);

      if (!authToken) {
        return JSON.stringify({ success: false, error: 'Authentication token is required for goal operations.' });
      }

      const GOALS_API_BASE_URL = `http://localhost:${process.env.PORT || 3333}/api/goals`;
      let url = GOALS_API_BASE_URL;
      let options = {
        headers: {
          Authorization: authToken,
          'Content-Type': 'application/json',
        },
      };
      let requestBody = {};

      try {
        switch (operation) {
          case 'create_goal':
            if (!title) return JSON.stringify({ success: false, error: "Title is required for 'create_goal'." });
            url += '/create';
            options.method = 'POST';
            requestBody = { title };
            if (description) requestBody.description = description;
            if (priority) requestBody.priority = priority;
            if (success_criteria) requestBody.success_criteria = success_criteria; // API expects an object
            options.body = JSON.stringify(requestBody);
            break;

          case 'list_all_goals':
            options.method = 'GET';
            // URL is already GOALS_API_BASE_URL
            break;

          case 'get_goal_details':
            if (!goal_id) return JSON.stringify({ success: false, error: "goal_id is required for 'get_goal_details'." });
            url += `/${goal_id}`;
            options.method = 'GET';
            break;

          case 'get_goal_status':
            if (!goal_id) return JSON.stringify({ success: false, error: "goal_id is required for 'get_goal_status'." });
            url += `/${goal_id}/status`;
            options.method = 'GET';
            break;

          case 'execute_goal_action':
            if (!goal_id) return JSON.stringify({ success: false, error: "goal_id is required for 'execute_goal_action'." });
            url += `/${goal_id}/execute`;
            options.method = 'POST';
            // No body needed for this action based on GoalRoutes
            options.body = JSON.stringify({}); // Send empty JSON object for POST
            break;

          case 'pause_goal_action':
            if (!goal_id) return JSON.stringify({ success: false, error: "goal_id is required for 'pause_goal_action'." });
            url += `/${goal_id}/pause`;
            options.method = 'POST';
            options.body = JSON.stringify({});
            break;

          case 'resume_goal_action':
            if (!goal_id) return JSON.stringify({ success: false, error: "goal_id is required for 'resume_goal_action'." });
            url += `/${goal_id}/resume`;
            options.method = 'POST';
            options.body = JSON.stringify({});
            break;

          case 'delete_goal_action':
            if (!goal_id) return JSON.stringify({ success: false, error: "goal_id is required for 'delete_goal_action'." });
            url += `/${goal_id}`;
            options.method = 'DELETE';
            break;

          case 'create_and_run_goal': {
            if (!title) return JSON.stringify({ success: false, error: "Title is required for 'create_and_run_goal'." });
            // Step 1: Create the goal
            url += '/create';
            options.method = 'POST';
            requestBody = { text: title };
            if (description) requestBody.text = `${title}: ${description}`;
            if (priority) requestBody.priority = priority;
            if (success_criteria) requestBody.success_criteria = success_criteria;
            options.body = JSON.stringify(requestBody);

            const createResp = await fetch(url, options);
            if (!createResp.ok) {
              const errText = await createResp.text();
              return JSON.stringify({ success: false, error: `Failed to create goal: ${errText}` });
            }
            const createData = await createResp.json();
            const newGoalId = createData.goal?.goalId;
            if (!newGoalId) {
              return JSON.stringify({ success: false, error: 'Goal created but no ID returned' });
            }

            // Step 2: Launch autonomous execution
            const maxIter = args.max_iterations || 20;
            const autoUrl = `${GOALS_API_BASE_URL}/${newGoalId}/execute-autonomous`;
            const autoResp = await fetch(autoUrl, {
              method: 'POST',
              headers: options.headers,
              body: JSON.stringify({ maxIterations: maxIter }),
            });
            if (!autoResp.ok) {
              const errText = await autoResp.text();
              return JSON.stringify({
                success: true,
                autonomous: false,
                operation,
                data: createData,
                warning: `Goal created but autonomous start failed: ${errText}`,
              });
            }

            return JSON.stringify({
              success: true,
              autonomous: true,
              operation,
              goal: {
                id: newGoalId,
                title: createData.goal?.title,
                description: createData.goal?.description,
                status: 'executing',
                priority: priority || 'medium',
                tasks: createData.goal?.tasks || [],
                task_count: createData.goal?.tasks?.length || 0,
                max_iterations: maxIter,
              },
              message: `Goal "${createData.goal?.title}" created and autonomous execution started with ${maxIter} max iterations.`,
            });
          }

          case 'execute_goal_autonomous': {
            if (!goal_id) return JSON.stringify({ success: false, error: "goal_id is required for 'execute_goal_autonomous'." });
            const maxIterations = args.max_iterations || 20;
            url += `/${goal_id}/execute-autonomous`;
            options.method = 'POST';
            options.body = JSON.stringify({ maxIterations });

            const execResp = await fetch(url, options);
            if (!execResp.ok) {
              const errText = await execResp.text();
              return JSON.stringify({ success: false, error: `Failed to start autonomous execution: ${errText}` });
            }

            return JSON.stringify({
              success: true,
              autonomous: true,
              operation,
              goal_id,
              max_iterations: maxIterations,
              status: 'executing',
              message: `Autonomous execution started for goal ${goal_id} with ${maxIterations} max iterations.`,
            });
          }

          default:
            return JSON.stringify({ success: false, error: `Unknown agnt_goals operation: ${operation}` });
        }

        const response = await fetch(url, options);
        const responseText = await response.text(); // Read text first for better error diagnosis

        if (!response.ok) {
          let errorDetails = responseText;
          try {
            // Attempt to parse if the error is JSON
            const jsonError = JSON.parse(responseText);
            errorDetails = jsonError.message || jsonError.error || responseText;
          } catch (e) {
            // Not JSON, use raw text
          }
          console.error(`agnt_goals API error: ${response.status} ${response.statusText}`, errorDetails);
          return JSON.stringify({
            success: false,
            error: `API request failed for operation '${operation}' with status ${response.status}: ${errorDetails}`,
            url,
            method: options.method,
          });
        }

        // Attempt to parse response as JSON if content-type suggests it or if it's not a DELETE
        if (options.method !== 'DELETE' && responseText) {
          try {
            const data = JSON.parse(responseText);
            return JSON.stringify({ success: true, operation, data });
          } catch (e) {
            // If parsing fails but response was OK (e.g. for non-JSON success responses)
            console.warn(`agnt_goals: Non-JSON response for supposedly successful ${operation} from ${url}:`, responseText);
            return JSON.stringify({ success: true, operation, data: responseText }); // Return raw text if not JSON
          }
        } else if ((options.method === 'DELETE' && response.status === 200) || response.status === 204) {
          // For DELETE, a 200/204 with no content is success
          return JSON.stringify({ success: true, operation, message: `Goal ${goal_id} deleted successfully (or action completed).` });
        }
        // Fallback for unexpected empty but OK responses
        return JSON.stringify({ success: true, operation, data: responseText || 'Operation completed successfully.' });
      } catch (error) {
        console.error(`Error in agnt_goals tool operation '${operation}':`, error);
        return JSON.stringify({ success: false, error: `Tool execution failed for '${operation}': ${error.message}` });
      }
    },
  }
};
