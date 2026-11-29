import { skillIdentity, isDefaultSkill } from '../../../utils/skillTrust.js';
import { LESSON_SCHEMA, prepareMemoryWrite } from '../../../utils/memoryLesson.js';
import { withToolActor, currentToolActor, hostedToolBoundaryRequired } from '../../security/toolRunAuthority.js';
import { randomUUID } from 'crypto';
import path from 'path';
import fetch from 'node-fetch';
import AGNT from '../../../libs/agnt2.js';
import jwt from 'jsonwebtoken';
import { serviceFailure, serverNow } from '../../agntServices.js';
import { sendMail, defaultInbox, listInbound } from '../../agntMail.js';



/**
 * activate_skill's search: the catalog lists rarely used skills by name only,
 * so this is how the model learns what one does before loading it.
 */
async function searchInstalledSkills(query, userId) {
  const { collectCatalogEntries, searchSkills } = await import('../../SkillService.js');
  return searchSkills(await collectCatalogEntries(userId), query);
}

export const communicationTools = {

  mention_agent: {
    schema: {
      type: 'function',
      function: {
        name: 'mention_agent',
        description:
          'Pass the floor to another agent IN THIS CONVERSATION (group chat). The mentioned agent responds next, in this same thread, seeing the full shared transcript. THIS TOOL IS TERMINAL: calling it ENDS your turn immediately — make it your LAST action, say anything you want to say BEFORE calling it, and never call it alongside other tools you still need results from. Use this instead of agnt_chat/agnt_agent when the user should SEE the agent\'s reply as its own message in the conversation (a group-chat turn) rather than you privately consulting the agent and summarizing.',
        parameters: {
          type: 'object',
          properties: {
            agentId: {
              type: 'string',
              description: "The agent to hand the floor to — the agent's UUID or exact display name (names are resolved automatically).",
            },
            note: {
              type: 'string',
              description: 'Optional short handoff note for the agent — what you want them to focus on. The agent sees this along with the full conversation.',
            },
          },
          required: ['agentId'],
        },
      },
    },
    execute: async (args, authToken) => {
      const { agentId, note } = args;
      if (!agentId || typeof agentId !== 'string') {
        return JSON.stringify({ success: false, error: 'agentId is required — the UUID or display name of the agent to mention.' });
      }
      try {
        const apiBaseUrl = `http://localhost:${process.env.PORT || 3333}/api`;
        const response = await fetch(`${apiBaseUrl}/agents`, {
          headers: { Authorization: authToken },
        });
        if (!response.ok) {
          return JSON.stringify({ success: false, error: `Failed to fetch agents: ${response.statusText}` });
        }
        const data = await response.json();
        const agents = data.agents || [];
        const needle = agentId.trim().toLowerCase();
        const match =
          agents.find((a) => a.id === agentId) ||
          agents.find((a) => (a.name || '').trim().toLowerCase() === needle) ||
          agents.find((a) => (a.name || '').trim().toLowerCase().includes(needle));
        if (!match) {
          return JSON.stringify({
            success: false,
            error: `No agent found matching "${agentId}". Available: ${agents.map((a) => a.name).join(', ') || '(none)'}`,
          });
        }
        return JSON.stringify({
          success: true,
          agentId: match.id,
          agentName: match.name,
          agentIcon: match.icon || null,
          note: typeof note === 'string' && note.trim() ? note.trim() : null,
          message: `Floor passed to @${match.name} — your turn ends here. @${match.name} will respond next in this conversation.`,
        });
      } catch (error) {
        return JSON.stringify({ success: false, error: `Failed to resolve agent: ${error.message}` });
      }
    },
  },

  start_chat: {
    schema: {
      type: 'function',
      function: {
        name: 'start_chat',
        description:
          'Hand a task to a NEW chat that works on it in the background, linked to this conversation. Returns immediately; when the new chat finishes, its outcome is reported back HERE automatically as a message. Use it for any substantial or multi-step task so this conversation stays free; call it once per task to run independent tasks in parallel. The new chat CANNOT see this conversation: the prompt must be a complete, self-contained brief (goal, inputs, constraints, what "done" looks like). Do not poll or wait for the result.',
        parameters: {
          type: 'object',
          properties: {
            title: {
              type: 'string',
              description: 'Short name for the new chat as it appears in the sidebar, e.g. "Competitor pricing research".',
            },
            prompt: {
              type: 'string',
              description: 'The full, self-contained task for the new chat. It is sent as that chat\'s first message.',
            },
          },
          required: ['title', 'prompt'],
        },
      },
    },
    execute: async (args, authToken, context) => {
      try {
        const { startSubChat } = await import('../subChats.js');
        const result = await startSubChat({
          userId: context?.userId,
          authToken,
          parentConversationId: context?.conversationId || null,
          title: args?.title,
          prompt: args?.prompt,
        });
        if (!result.success) return JSON.stringify(result);
        const { finished: _backgroundRun, ...started } = result;
        return JSON.stringify({
          ...started,
          message: `Started "${started.title}" in a new chat. It works in the background and reports back here when done — tell the user it has started and move on.`,
        });
      } catch (error) {
        return JSON.stringify({ success: false, error: `Could not start the chat: ${error.message}` });
      }
    },
  },

  continue_chat: {
    schema: {
      type: 'function',
      function: {
        name: 'continue_chat',
        description:
          'Send a message into one of the chats you started with start_chat, as its next turn: the user\'s answer to a question it asked ("needs input"), or a follow-up. It carries on in that same chat with everything it already did, in the background, and reports back HERE when that turn ends. Returns immediately. Use the chat id from its report. The message must be complete: relay the user\'s answer in full.',
        parameters: {
          type: 'object',
          properties: {
            chat: { type: 'string', description: 'The chat id from the report (continue_chat with chat "...").' },
            message: { type: 'string', description: 'The user\'s answer or the follow-up, in full.' },
          },
          required: ['chat', 'message'],
        },
      },
    },
    execute: async (args, authToken, context) => {
      try {
        const { continueSubChat } = await import('../subChats.js');
        const result = await continueSubChat({
          userId: context?.userId,
          authToken,
          mainConversationId: context?.conversationId || null,
          outputId: typeof args?.chat === 'string' ? args.chat.trim() : '',
          message: args?.message,
        });
        if (!result.success) return JSON.stringify(result);
        const { finished: _backgroundRun, ...continued } = result;
        return JSON.stringify({
          ...continued,
          message: `Sent to "${continued.title}". It carries on in the background and reports back here when done — tell the user and move on.`,
        });
      } catch (error) {
        return JSON.stringify({ success: false, error: `Could not continue the chat: ${error.message}` });
      }
    },
  },

  text_user: {
    schema: {
      type: 'function',
      function: {
        name: 'text_user',
        description:
          'Send the user a text message on their linked phone (Text Annie, mobile.agnt.gg): a reminder, a heads-up, a follow-up they asked for. Counts as one text against their monthly allowance. For a reminder at a later time, schedule this call with _executeAsync + _delayFirst + _interval (seconds until it is due) + _stopAfter: 1. Finished sub-chats are texted automatically; do not text those yourself.',
        parameters: {
          type: 'object',
          properties: {
            text: {
              type: 'string',
              description: 'The message, written as a short text: plain words, no markdown.',
            },
          },
          required: ['text'],
        },
      },
    },
    execute: async (args) => {
      const text = typeof args?.text === 'string' ? args.text.trim() : '';
      if (!text) return JSON.stringify({ success: false, error: 'text is required.' });
      try {
        const { textUser, textQueueReceipt } = await import('../../mobileOutbound.js');
        // One key per call: a network retry inside it is one text, a
        // scheduled repeat is a new one.
        // To the caller's own phone: on a team instance a teammate's turn texts them, not the owner.
        const result = await textUser({ text, key: `tool-${randomUUID()}`, userId: currentToolActor() || null });
        if (result.sent) return JSON.stringify(textQueueReceipt(result));
        const why = {
          no_phone: 'No phone is linked. The user can link one in Settings → Text Annie.',
          allowance_exhausted: "This month's texts are used up, so nothing was sent.",
          not_subscribed: 'Texting needs AGNT Pro.',
          signed_out: 'Not signed in to AGNT.',
          queue_unconfirmed: 'The gateway did not confirm a queue entry. Delivery is unknown; do not claim the user was texted.',
        }[result.reason];
        return JSON.stringify({ success: false, error: why || `The text was not sent (${result.reason}).` });
      } catch (error) {
        return JSON.stringify({ success: false, error: `The text was not sent: ${error.message}` });
      }
    },
  },

  file_operations: {
    schema: {
      type: 'function',
      function: {
        name: 'file_operations',
        description:
          'Perform file system operations - read, write, list, mkdir, check existence, copy, move, and execute files and directories. Use caution with delete, write, move, and execute operations. NEVER truncate the file contents. CRITICAL: DO NOT use this tool to read image files - images uploaded by users are automatically available for vision analysis.',
        parameters: {
          type: 'object',
          properties: {
            operation: {
              type: 'string',
              enum: ['read', 'write', 'list', 'delete', 'mkdir', 'exists', 'copy', 'move', 'execute'],
              description:
                'File operation to perform. NOTE: Do NOT use "read" operation on image files (.png, .jpg, .jpeg, .gif, .webp) - they are handled by vision models.',
            },
            path: {
              type: 'string',
              description:
                "File or directory path. Paths should be relative to the server's execution directory or absolute if necessary and permitted. For 'execute', this is the path to the executable file. WARNING: Do NOT read image files - they are automatically processed for vision analysis.",
            },
            content: {
              type: 'string',
              description: 'Content to write (for write operation)',
            },
            destination: {
              type: 'string',
              description: 'Destination path (for copy/move operations)',
            },
            args: {
              type: 'array',
              items: { type: 'string' },
              description: "Optional array of arguments to pass to the executable file (for 'execute' operation).",
            },
            encoding: {
              type: 'string',
              default: 'utf8',
              description: "File encoding (e.g., 'utf8', 'base64') for read/write operations.",
            },
            timeoutMs: {
              type: 'number',
              default: 60000,
              description:
                "Max wall-clock time in milliseconds before the process tree is force-killed. Only applies to operation: 'execute'. Default 60000 (60s). Pass 0 to disable the timeout — use this for long-running background work, ALWAYS combined with _executeAsync: true so the user keeps a Stop button. For finite long jobs, pass an explicit number (e.g. 3600000 for 1 hour).",
            },
          },
          required: ['operation', 'path'],
        },
      },
    },
    execute: async (args, authToken, context) => {
      if (hostedToolBoundaryRequired()) {
        const { isolatedFileCall } = await import('../../security/toolFiles.js');
        return isolatedFileCall('legacy-file', 'file_operations', args);
      }
      const { executeLegacyFileOperation } = await import('../legacyFileOperation.js');
      return executeLegacyFileOperation(args, authToken, context);
    },
  },

  send_email: {
    schema: {
      type: 'function',
      function: {
        name: 'send_email',
        description: 'Sends an email from your agent inbox on mail.agnt.gg. Included with AGNT Pro.',
        parameters: {
          type: 'object',
          properties: {
            to: {
              type: 'string',
              description: "The recipient's email address (e.g., 'recipient@example.com').",
            },
            subject: {
              type: 'string',
              description: 'The subject line of the email.',
            },
            body: {
              type: 'string',
              description: 'The content of the email. Can be plain text or HTML.',
            },
            isHtml: {
              type: 'boolean',
              default: false,
              description: 'Set to true if the body is HTML content, false for plain text. Defaults to false.',
            },
            senderName: {
              type: 'string',
              description: "Optional. The name to display as the sender (e.g., 'My Application'). If not provided, a default will be used.",
            },
          },
          required: ['to', 'subject', 'body'],
        },
      },
    },
    execute: async ({ to, subject, body, isHtml = false, senderName }, _authToken, context) => {
      console.log(`Tool call: send_email to: ${to}`);
      if (!to || !subject || !body) return JSON.stringify({ success: false, error: 'to, subject and body are required.' });
      try {
        const result = await sendMail({ to, subject, text: isHtml ? String(body).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim() : body, html: isHtml ? body : undefined, actor: context?.userId });
        return JSON.stringify({ success: true, messageId: result.id, state: result.state, from: result.from, to, subject, ...(senderName ? { note: 'senderName is not applied; mail is sent from your agent inbox ' + result.from } : {}) });
      } catch (error) {
        return JSON.stringify(serviceFailure(error));
      }
    },
  },

  my_email_inbox: {
    schema: {
      type: 'function',
      function: {
        name: 'my_email_inbox',
        description:
          "Your own agent email address and the mail it has received. Use the address wherever an email is needed (signing up for a service in the browser, a contact form, giving it to someone), then call this again to read the verification code, magic link or reply that arrives. The address is yours alone; on a team, each person has their own. Included with AGNT Pro.",
        parameters: {
          type: 'object',
          properties: {
            since_minutes: {
              type: 'number',
              default: 60,
              description: 'Only mail received in the last N minutes (default 60, up to 10080 = 7 days). Use 0 to get just the address.',
            },
            limit: {
              type: 'number',
              default: 10,
              description: 'At most this many messages, newest first (default 10, max 25).',
            },
          },
        },
      },
    },
    execute: async ({ since_minutes = 60, limit = 10 } = {}, _authToken, context) => {
      const actor = context?.userId;
      try {
        const inbox = await defaultInbox(actor);
        const minutes = Math.min(Math.max(Number(since_minutes) || 0, 0), 10080);
        if (minutes === 0) return JSON.stringify({ success: true, address: inbox.address, messages: [] });
        const count = Math.min(Math.max(Number(limit) || 10, 1), 25);
        const { messages } = await listInbound({ since: serverNow() - minutes * 60_000, limit: 25, actor });
        const newest = messages.slice(-count).reverse().map((m) => ({
          from: m.from,
          subject: m.subject,
          receivedAt: m.createdAt ? new Date(m.createdAt).toISOString() : null,
          text: String(m.text || '').slice(0, 4000),
        }));
        return JSON.stringify({ success: true, address: inbox.address, messages: newest });
      } catch (error) {
        return JSON.stringify(serviceFailure(error));
      }
    },
  },


  get_agnt_api: {
    schema: {
      type: 'function',
      function: {
        name: 'get_agnt_api',
        description:
          'Look up AGNT backend API endpoints. Call without a section for an overview of all endpoints, or with a section name for full details including request/response shapes and auth requirements. The overview includes correct boilerplate for both browser/widget context (the global `agnt` SDK — agnt.tool / agnt.fetch / agnt.user) and server context (process.env.AGNT_AUTH_TOKEN). Use whichever pattern matches your runtime.',
        parameters: {
          type: 'object',
          properties: {
            section: {
              type: 'string',
              description: 'API section to get details for. Omit for a full overview of all endpoints.',
            },
          },
        },
      },
    },
    execute: async ({ section }) => {
      const { getOverview, getSectionDetail } = await import('../apiReference.js');
      const reference = section ? getSectionDetail(section) : getOverview();
      return JSON.stringify({
        success: true,
        reference,
        message: section
          ? `API details for "${section}" section returned.`
          : 'Full API overview returned. Call again with a section name for endpoint details.',
      });
    },
  },


  /**
   * activate_skill - Agent Skills standard (agentskills.io)
   * Loads full skill instructions on demand (Tier 2 progressive disclosure).
   */
  activate_skill: {
    schema: {
      type: 'function',
      function: {
        name: 'activate_skill',
        description:
          'Activate a skill to load its full instructions into context. Call this when a user request matches a skill from the <available-skills> catalog. Returns the complete skill instructions and lists any bundled resources (scripts, references, assets). With "search" instead, returns matching skill names and gists without activating anything.',
        parameters: {
          type: 'object',
          properties: {
            skill_name: {
              type: 'string',
              description: 'Skill name, or omit when using an exact skill_id.',
            },
            search: { type: 'string', description: 'Keywords to find skills by name and description. Use alone; activates nothing.' },
            skill_id: { type: 'string', description: 'Exact database skill ID, preferred for linked procedures.' },
            allow_draft: { type: 'boolean', description: 'Explicitly load an unverified draft for review/testing, not as a trusted default.' },
            version_id: { type: 'string', description: 'Exact draft version to review/test; requires allow_draft.' },
          },

        },
      },
    },
    execute: async ({ skill_name, skill_id, allow_draft = false, version_id, search }, authToken, context) => {
      try {
        if (typeof search === 'string' && search.trim()) {
          if (skill_name || skill_id) throw new Error('Use search alone, or skill_name OR skill_id');
          if (!context?.userId) throw new Error('User context required');
          return JSON.stringify({ success: true, matches: await searchInstalledSkills(search, context.userId) });
        }
        if ((!skill_name && !skill_id) || (skill_name && skill_id)) throw new Error('Use skill_name OR skill_id');
        if (version_id && (!skill_id || !allow_draft)) throw new Error('Draft version requires skill_id and allow_draft');
        if (!context?.userId) throw new Error('User context required');
        if (!context.activatedSkills) context.activatedSkills = new Set();
        let skillContent = null, resources = null, source = null, identity = null;
        if (!skill_id) {
          const Discovery = (await import('../../SkillDiscoveryService.js')).default;
          skillContent = await Discovery.getSkillContentFor(skill_name, context.userId);
          if (skillContent) {
            source = 'filesystem';
            if (!isDefaultSkill({metadata:skillContent.frontmatter?.metadata}) && !allow_draft) throw new Error('Draft requires allow_draft for explicit review');
            resources = await Discovery.listResourcesFor(skill_name, context.userId);
            identity = skillIdentity({ ...skillContent, metadata:skillContent.frontmatter?.metadata }, source);
          }
        }
        if (!skillContent) {
          const SkillModel = (await import('../../../models/SkillModel.js')).default;
          const owned = await SkillModel.findAll(context.userId);
          const match = owned.find(skill => skill_id ? skill.id === skill_id : skill.name === skill_name || skill.slug === skill_name);
          if (match) {
            if (!isDefaultSkill(match) && !allow_draft) throw new Error('Draft requires allow_draft for explicit review');
            let instructions = match.instructions;
            identity = skillIdentity(match);
            if (version_id) {
              const Version = (await import('../../../models/SkillVersionModel.js')).default;
              const version = await Version.findById(version_id);
              if (!version || version.skill_id !== match.id || version.user_id !== context.userId || version.status !== 'draft') throw new Error('Draft version not found');
              instructions = version.instructions;
              identity = { ...skillIdentity(match, 'database', instructions), version:version.version, version_id, verification_status:'draft' };
            }
            skillContent = { name:match.slug || match.name, instructions,
              frontmatter:{license:match.license,compatibility:match.compatibility,'allowed-tools':match.allowed_tools,metadata:match.metadata} };
            source = 'database';
          }
        }
        if (!skillContent) throw new Error('Skill not found');
        const activationKey = identity.skill_id + ':' + identity.content_hash;
        const already = context.activatedSkills.has(activationKey);
        context.activatedSkills.add(activationKey);
        context.activatedSkills.add(skillContent.name);
        if (already) return JSON.stringify({success:true,already_activated:true,...identity,skill_name:skillContent.name});

        // Build structured response with skill content
        const result = {
          success: true,
          skill_name: skillContent.name,
          ...identity,
          source,
          instructions: skillContent.instructions || '',
        };

        // Include compatibility notes if present
        if (skillContent.frontmatter?.compatibility) {
          result.compatibility = skillContent.frontmatter.compatibility;
        }

        // Surface inter-skill relations (metadata.relations) as activation hints.
        // Hints only — never auto-activation; the model stays in the loop.
        try {
          const { extractRelations, buildActivationRelationsPayload } = await import('../../../utils/skillRelations.js');
          const relations = extractRelations(skillContent.frontmatter?.metadata);
          let supersededBy = [];
          if (source === 'filesystem') {
            try {
              const SkillDiscoveryService = (await import('../../SkillDiscoveryService.js')).default;
              supersededBy = await SkillDiscoveryService.getSupersededByFor(skill_name, context.userId);
            } catch { /* discovery unavailable */ }
          }
          const relationsPayload = buildActivationRelationsPayload({
            relations,
            supersededBy,
            activatedSkills: context.activatedSkills,
          });
          if (relationsPayload) Object.assign(result, relationsPayload);
        } catch (e) {
          // Relations are best-effort enrichment — never fail activation over them
          console.warn('[activate_skill] Relations enrichment failed:', e.message);
        }

        // Include resource listing (not content - model reads on demand)
        if (resources) {
          const resourceList = [];
          for (const [category, files] of Object.entries(resources)) {
            for (const file of files) {
              resourceList.push({ category, name: file.name, path: file.absolutePath });
            }
          }
          if (resourceList.length > 0) {
            result.bundled_resources = resourceList;
            result.resource_note = 'Use your file-read tool to access these resources when the skill instructions reference them.';
          }
        }

        // Include skill directory for resolving relative paths
        if (skillContent.dirPath) {
          result.skill_directory = skillContent.dirPath;
        }

        return JSON.stringify(result);
      } catch (error) {
        console.error('[activate_skill] Error:', error);
        return JSON.stringify({
          success: false,
          error: `Failed to activate skill "${skill_name}": ${error.message}`,
        });
      }
    },
  },


  save_agent_memory: {
    schema: { type: 'function', function: {
      name: 'save_agent_memory',
      description: 'Search get_agent_memories(query) first. Reuse an existing lesson or retain nothing unless there is new evidence. Behavioral learning requires lesson {when, action, boundary, evidence}. Explicit user facts/preferences/corrections require user_statement quoting this episode. Do not save episode summaries.',
      parameters: { type: 'object', properties: {
        memory_type: { type: 'string', enum: ['fact', 'preference', 'correction', 'context', 'pattern', 'tool_insight', 'workflow_insight', 'prompt_guidance'] },
        content: { type: 'string', description: 'Concise memory; structured lesson fields are authoritative for lessons.' },
        lesson: LESSON_SCHEMA,
        user_statement: { type: 'string', description: 'Exact supporting words from the current user message.' },
      }, required: ['memory_type', 'content'] },
    } },
    execute: async (args, authToken, context) => {
      try {
        const write = prepareMemoryWrite(args, {
          userId: context?.userId, agentId: !context?.agentId || context.agentId === 'agent-chat' ? 'orchestrator' : context.agentId,
          executionId: context?.executionId, conversationId: context?.conversationId, userText: context?.latestUserMessage,
        });
        const AgentMemoryModel = (await import('../../../models/AgentMemoryModel.js')).default;
        const id = await AgentMemoryModel.create(write);
        return JSON.stringify({ success: true, message: 'Memory retained (new or exact existing lesson)', id });
      } catch (error) {
        console.warn('[save_agent_memory] Not retained:', error.message);
        return JSON.stringify({ success: false, error: error.message });
      }
    },
  },


  get_agent_memories: {
    schema: { type: 'function', function: {
      name: 'get_agent_memories',
      description: 'Search the full authorized memory index with query, fetch one full record with memory_id, or list recent memories. query and memory_id are mutually exclusive.',
      parameters: { type: 'object', properties: {
        memory_type: { type: 'string', enum: ['fact', 'preference', 'correction', 'context', 'pattern', 'tool_insight', 'workflow_insight', 'prompt_guidance'] },
        memory_id: { type: 'string' }, query: { type: 'string' },
      } },
    } },
    execute: async (args, authToken, context) => {
      try {
        if (args.memory_id !== undefined && args.query !== undefined) throw new Error('Use memory_id OR query, not both');
        if (args.memory_id !== undefined && !args.memory_id?.trim()) throw new Error('memory_id must be nonempty');
        const AgentMemoryModel = (await import('../../../models/AgentMemoryModel.js')).default;
        const scope = { userId: context?.userId, agentId: context?.agentId, memoryType: args.memory_type, limit: 30 };
        const memories = args.query !== undefined
          ? await AgentMemoryModel.searchRelevant({ ...scope, query: args.query })
          : await AgentMemoryModel.findAuthorized({ ...scope, memoryId: args.memory_id });
        return JSON.stringify({ success: true, count: memories.length, memories: memories.map(memory => ({
          id: memory.id, type: memory.memory_type, content: memory.content,
          relevance: memory.relevance_score, created: memory.created_at,
        })) });
      } catch (error) {
        console.warn('[get_agent_memories] Failed:', error.message);
        return JSON.stringify({ success: false, error: error.message });
      }
    },
  },


  record_memory_use: {
    schema: { type: 'function', function: {
      name: 'record_memory_use',
      description: 'Record once when a prior memory materially changed an action. State the application and optionally cite completed tool_call_ids from this execution. This logs reported application, not verified success. It creates no memory and changes no score.',
      parameters: { type: 'object', properties: {
        memory_id: { type: 'string' }, application: { type: 'string', minLength: 1, maxLength: 1000 },
        evidence_tool_call_ids: { type: 'array', maxItems: 20, items: { type: 'string' } },
      }, required: ['memory_id', 'application'] },
    } },
    execute: async (args, authToken, context) => {
      try {
        if (!context?.userId || !context?.executionId) throw new Error('An authenticated execution is required');
        if (typeof args.memory_id !== 'string' || !args.memory_id.trim()) throw new Error('memory_id required');
        if (typeof args.application !== 'string' || !args.application.trim() || args.application.length > 1000) throw new Error('application must contain 1-1000 characters');
        const evidence = args.evidence_tool_call_ids ?? [];
        if (!Array.isArray(evidence) || evidence.length > 20 || evidence.some(id => typeof id !== 'string' || !id)) throw new Error('Invalid evidence_tool_call_ids');
        const AgentMemoryModel = (await import('../../../models/AgentMemoryModel.js')).default;
        const [memory] = await AgentMemoryModel.findAuthorized({ userId: context.userId, agentId: context.agentId, memoryId: args.memory_id });
        if (!memory) throw new Error('Memory not found');
        const db = (await import('../../../models/database/index.js')).default;
        const execution = await new Promise((resolve, reject) => db.get(
          'SELECT id FROM agent_executions WHERE id = ? AND user_id = ?', [context.executionId, context.userId],
          (err, row) => err ? reject(err) : resolve(row)));
        if (!execution) throw new Error('Execution not found');
        const ids = [...new Set(evidence)];
        if (ids.length) {
          const rows = await new Promise((resolve, reject) => db.all(
            `SELECT tool_call_id FROM agent_tool_executions WHERE execution_id = ? AND status = 'completed'
             AND tool_name != 'record_memory_use' AND tool_call_id IN (${ids.map(() => '?').join(',')})`,
            [context.executionId, ...ids], (err, rows) => err ? reject(err) : resolve(rows || [])));
          if (new Set(rows.map(row => row.tool_call_id)).size !== ids.length) throw new Error('Evidence must reference completed tool calls in this execution');
        }
        // The ordinary tool-execution logger persists this receipt, including inputs and output.
        return JSON.stringify({ success: true, status: 'reported_application', memory_id: memory.id,
          execution_id: context.executionId, application: args.application.trim(), evidence_tool_call_ids: ids });
      } catch (error) {
        console.warn('[record_memory_use] Rejected:', error.message);
        return JSON.stringify({ success: false, error: error.message });
      }
    },
  },


  recall: {
    schema: {
      type: 'function',
      function: {
        name: 'recall',
        description:
          'Hybrid full-text search across the user\'s persistent history: conversations, agent/orchestrator runs, generated content outputs, extracted insights, agent memory, and workflow versions. Use this whenever the user asks "what did you do", "find that earlier conversation", "search my history", "did we ever build X", etc. Results are ranked by relevance (BM25). Returns up to `limit` rows with kind, id, timestamp, title, snippet, and a `meta` object containing IDs you can pass to `get_trace` for full detail.',
        parameters: {
          type: 'object',
          properties: {
            query: {
              type: 'string',
              description: 'Keyword(s) to search for. Tokens are AND-ed and prefix-matched (e.g. "pokemon" matches "pokémon-red"). If omitted, returns the most recent rows in the date range.',
            },
            since: {
              type: 'string',
              description: 'ISO-8601 lower bound (inclusive). e.g. "2026-05-19T00:00:00Z". Optional.',
            },
            until: {
              type: 'string',
              description: 'ISO-8601 upper bound (inclusive). Optional.',
            },
            sources: {
              type: 'array',
              items: {
                type: 'string',
                enum: ['conversations', 'executions', 'outputs', 'insights', 'memory', 'versions'],
              },
              description: 'Subset of sources to search. Omit to search all.',
            },
            limit: {
              type: 'integer',
              description: 'Max results to return (default 50, max 200).',
            },
          },
        },
      },
    },
    execute: async (args, authToken, context) => {
      try {
        const { query, since, until, sources, limit } = args || {};
        let userId = context?.userId;
        if (!userId && authToken) {
          try {
            const decoded = jwt.decode(authToken.replace('Bearer ', ''));
            userId = decoded?.id || decoded?.userId || decoded?.user_id || decoded?.sub || null;
          } catch (_) { /* ignore */ }
        }
        if (!userId) return JSON.stringify({ success: false, error: 'User context required for recall' });

        const MemorySearchService = (await import('../../MemorySearchService.js')).default;
        const results = await MemorySearchService.search({
          userId,
          q: query,
          since,
          until,
          sources,
          limit: Math.min(parseInt(limit, 10) || 50, 200),
        });
        return JSON.stringify({ success: true, count: results.length, results });
      } catch (error) {
        console.error('[recall] Error:', error);
        return JSON.stringify({ success: false, error: error.message });
      }
    },
  },


  list_recent: {
    schema: {
      type: 'function',
      function: {
        name: 'list_recent',
        description:
          'List the most recent rows from the user\'s history without a keyword filter. Use this for "what did you do last week" or "show me my recent activity" questions where the user is asking for a date-bounded summary, not a search. Returns conversations, executions, outputs, insights, memories, and workflow versions interleaved by timestamp DESC. Each row has the same shape as `recall`.',
        parameters: {
          type: 'object',
          properties: {
            days: {
              type: 'integer',
              description: 'Number of days back from now to include (default 7).',
            },
            kind: {
              type: 'string',
              enum: ['conversations', 'executions', 'outputs', 'insights', 'memory', 'versions'],
              description: 'Optional: limit to a single source kind. Omit to include all.',
            },
            limit: {
              type: 'integer',
              description: 'Max results to return (default 100, max 500).',
            },
          },
        },
      },
    },
    execute: async (args, authToken, context) => {
      try {
        const { days, kind, limit } = args || {};
        let userId = context?.userId;
        if (!userId && authToken) {
          try {
            const decoded = jwt.decode(authToken.replace('Bearer ', ''));
            userId = decoded?.id || decoded?.userId || decoded?.user_id || decoded?.sub || null;
          } catch (_) { /* ignore */ }
        }
        if (!userId) return JSON.stringify({ success: false, error: 'User context required for list_recent' });

        const MemorySearchService = (await import('../../MemorySearchService.js')).default;
        const results = await MemorySearchService.listRecent({
          userId,
          days: Math.max(parseInt(days, 10) || 7, 1),
          kind: kind || undefined,
          limit: Math.min(parseInt(limit, 10) || 100, 500),
        });
        return JSON.stringify({ success: true, count: results.length, results });
      } catch (error) {
        console.error('[list_recent] Error:', error);
        return JSON.stringify({ success: false, error: error.message });
      }
    },
  },


  get_trace: {
    schema: {
      type: 'function',
      function: {
        name: 'get_trace',
        description:
          'Fetch full detail for a single agent/orchestrator run: the user\'s prompt, your final response, every tool call with its input/output/error, timestamps, token usage, and cost. Pass the `execution_id` you got back from `recall` or `list_recent` (it lives in result.meta.execution_id for kind=execution). Use this to reconstruct exactly what happened in a past run.',
        parameters: {
          type: 'object',
          properties: {
            execution_id: {
              type: 'string',
              description: 'The agent_executions row id (UUID).',
            },
          },
          required: ['execution_id'],
        },
      },
    },
    execute: async (args, authToken, context) => {
      try {
        const { execution_id } = args || {};
        if (!execution_id) return JSON.stringify({ success: false, error: 'execution_id is required' });

        let userId = context?.userId;
        if (!userId && authToken) {
          try {
            const decoded = jwt.decode(authToken.replace('Bearer ', ''));
            userId = decoded?.id || decoded?.userId || decoded?.user_id || decoded?.sub || null;
          } catch (_) { /* ignore */ }
        }
        if (!userId) return JSON.stringify({ success: false, error: 'User context required for get_trace' });

        const MemorySearchService = (await import('../../MemorySearchService.js')).default;
        const trace = await MemorySearchService.getTrace({ executionId: execution_id, userId });
        if (!trace) return JSON.stringify({ success: false, error: 'Trace not found' });
        return JSON.stringify({ success: true, trace });
      } catch (error) {
        console.error('[get_trace] Error:', error);
        return JSON.stringify({ success: false, error: error.message });
      }
    },
  }
};
