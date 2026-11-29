import AuthManager from '../services/auth/AuthManager.js';
import fs from 'fs/promises';
import path from 'path';
import PathManager from '../utils/PathManager.js';
import RAG from '../services/ai/RagService.js';

class StreamForgeMixin {
  async generateTool(templateOverview, provider, model) {
    const toolGenerationPrompt = `[PRIORITIZE THESE INSTRUCTIONS AND ESPECIALLY THE TEMPLATE BELOW]:
      Generate a detailed and complete JSON template with all fields and initial instructions based on the user's template overview requirements.
      
      [TOOL TYPES]:
      1. AI Prompt Tool (Default): Uses an LLM to process text. Must include "template-instructions" field.
      2. Code Tool (JavaScript/Python): Executes code. Must include "base" ("JavaScript" or "Python") and "code" fields.

      [GENERAL INSTRUCTIONS]:
      The template should include a "name", a "description" for the tool itself, and a "fields" array.
      The "fields" array should contain objects, each with at least "name", "value", and "type".
      You have the types "text", "textarea", and "file" to choose from for the fields.
      Always return as a complete JSON string with properties double quoted.
      Think step by step about the best fields and information to include as the template.
      DO NOT USE MARKDOWN AT ALL FOR THIS PARTICULAR QUERY, JUST THE OBJECT PLEASE WITH NO EXPLAINATION OR COMMENTARY WHATSOEVER.
      DO NOT INCLUDE THE OUTERMOST "'''json" OR FINAL "'''" IN YOUR RESULT. I WILL HANDLE THAT EXTERNALLY!!

      [FOR AI PROMPT TOOLS]:
      - One of the fields must be named "template-instructions" and its "value" should contain the instructions for the AI that will use this tool template.
      
      [FOR CODE TOOLS]:
      - Set "base" property to "JavaScript" or "Python".
      - Include a "code" property with the actual code to execute.
      - The "fields" array should define the input parameters that will be passed to the code.
      - Do NOT include "template-instructions" for code tools.
      - For JavaScript: Code runs in a Node.js environment. Use 'params.paramName' to access parameters. Return result.
      - For Python: Code runs in a Python environment. Use 'params.paramName' to access parameters. Define a 'result' variable with the output.

      [CODE TIPS]:
      
      [JAVASCRIPT TIPS]:
      // Input parameters: Access with params.paramName

      // Example with params "url" and "method":
      const url = params.url || '';
      const method = params.method || 'GET';

      // Your code here
      let finalUrl = url;
      if (!finalUrl.startsWith('http://') && !finalUrl.startsWith('https://')) {
        finalUrl = 'https://' + finalUrl;
      }

      // YOU MUST RETURN AN OBJECT!!! - success/error wrapped automatically
      return {
          url: finalUrl,
          method: method
      };

      [AUTHENTICATING APPS IN JAVASCRIPT]:

      // Get the current user's ID for the auth
      const userId = workflowContext.userId;

      // Use AuthManager to get a valid token from the system
      const githubToken = await AuthManager.getValidAccessToken(userId, 'github');

      // Make an API call with the token
      const response = await fetch('https://api.github.com/user', {
        headers: {
          'Authorization': \`Bearer \${githubToken}\`
        }
      });

      const userData = await response.json();

      // Return the result YOU MUST RETURN AN OBJECT!!!
      return { result: userData };

      [PYTHON TIPS]:
      # Input parameters: Access with params.paramName

      # Example with params "url" and "method":
      url = params.url if hasattr(params, 'url') else ''
      method = params.method if hasattr(params, 'method') else 'GET'

      # Your code here
      if not url.startswith('http://') and not url.startswith('https://'):
          url = 'https://' + url

      # MUST use return (or print) - success/error wrapped automatically YOU MUST RETURN AN OBJECT!!!
      # IF YOU DONT RETURN AN OBJECT IT WONT RUN!!!!
      return {
          "url": url,
          "method": method
      }

      # Alternative: print also works
      # print({"url": url, "method": method})

      [TEMPLATE OVERVIEW]:
      ${templateOverview}

      [EXAMPLE TEMPLATE OBJECTS]:

      [EXAMPLE 1 - AI PROMPT TOOL]:
      "{
        "id": "template-home-renovation-advisor",
        "name": "Home Renovation Advisor",
        "description": "An AI assistant to help plan and get advice on home renovation projects.",
        "fields": [
            {
                "name": "template-name",
                "value": "Home Renovation Advisor",
                "type": "text"
            },
            {
                "name": "template-instructions",
                "value": "Provide suggestions for home renovation projects, including design ideas, material recommendations, and cost estimations based on the provided room type, design preferences, and budget.",
                "type": "textarea"
            },
            {
                "name": "room-type",
                "value": "",
                "type": "textarea"
            },
            {
                "name": "design-preferences",
                "value": "",
                "type": "textarea"
            },
            {
                "name": "budget",
                "value": "",
                "type": "textarea"
            }
        ]
      }"

      [EXAMPLE 2 - JAVASCRIPT CODE TOOL]:
      "{
          "id": "template-fibonacci-calculator",
          "name": "Fibonacci Calculator",
          "description": "Calculates the nth Fibonacci number using JavaScript.",
          "base": "JavaScript",
          "code": "const n = parseInt(params.n);\\nif (isNaN(n)) return { error: 'Invalid input' };\\n\\nlet a = 0, b = 1;\\nfor (let i = 2; i <= n; i++) {\\n  let temp = a + b;\\n  a = b;\\n  b = temp;\\n}\\n\\nreturn { result: n === 0 ? a : b };",
          "fields": [
              {
                  "name": "template-name",
                  "value": "Fibonacci Calculator",
                  "type": "text"
              },
              {
                  "name": "n",
                  "value": "10",
                  "type": "text"
              }
          ]
      }"

      [EXAMPLE 3 - PYTHON CODE TOOL]:
      "{
          "id": "template-data-analyzer",
          "name": "Data Analyzer",
          "description": "Analyzes a list of numbers using Python.",
          "base": "Python",
          "code": "import statistics\\n\\nnumbers_str = params.numbers if hasattr(params, 'numbers') else ''\\nnumbers = [float(x) for x in numbers_str.split(',')]\\nmean = statistics.mean(numbers)\\nmedian = statistics.median(numbers)\\n\\nresult = { 'mean': mean, 'median': median, 'count': len(numbers) }",
          "fields": [
              {
                  "name": "template-name",
                  "value": "Data Analyzer",
                  "type": "text"
              },
              {
                  "name": "numbers",
                  "value": "1, 2, 3, 4, 5",
                  "type": "textarea"
              }
          ]
      }"

      [NEW TEMPLATE OBJECT]:'''json`;

    try {
      // ONE provider path (see _generate): the requested model first, the
      // account chain as failover.
      const { text } = await this._generate({
        provider,
        model,
        systemPrompt: 'Generate valid JSON based on the user instructions. Return ONLY JSON with no additional text.',
        userPrompt: toolGenerationPrompt,
      });
      return { template: this._removeMarkdownJson(text) };
    } catch (error) {
      console.error('Error generating tool template:', error);
      throw error;
    }
  }
  // _codexResponsesGenerate lived here: a hand-rolled Codex Responses call the
  // four generator ladders used for the 'openai-codex' arm. Those arms are
  // gone and it had no other caller, so it is deleted rather than left as a
  // second Codex implementation that could drift from the adapter's — which is
  // exactly how this file came to need `session_id` and never get it.

  _removeMarkdownJson(text) {
    // Remove <think>...</think> blocks from the response
    text = text.replace(/<think>[\s\S]*?<\/think>/gs, '');

    // Remove any markdown code block markers
    text = text.replace(/^\s*```json\s*/i, '');
    text = text.replace(/^\s*```\s*/i, '');
    text = text.replace(/\s*```\s*$/i, '');

    // Remove any trailing text after the JSON object
    // Find the last closing brace and truncate everything after it
    const lastBraceIndex = text.lastIndexOf('}');
    if (lastBraceIndex !== -1) {
      text = text.substring(0, lastBraceIndex + 1);
    }

    // Find the first opening brace and remove everything before it
    const firstBraceIndex = text.indexOf('{');
    if (firstBraceIndex !== -1) {
      text = text.substring(firstBraceIndex);
    }

    return text.trim();
  }
  async loadWorkflows() {
    const workflows = [];
    const embeddings = [];

    // We read example workflows from the source (ASAR) directly since they are static
    const sourceWorkflowDir = PathManager.getSourcePath('src/stream/example_workflows');
    // We store/cache embeddings in userData so we can write to them if needed
    const embeddingDir = PathManager.getPath('example_workflow_embeddings');

    if (!(await fs.stat(embeddingDir).catch(() => false))) {
      await fs.mkdir(embeddingDir, { recursive: true });
    }

    // List files from source directory
    const files = await fs.readdir(sourceWorkflowDir);

    for (const file of files) {
      if (path.extname(file) === '.json') {
        const filePath = path.join(sourceWorkflowDir, file);
        const content = await fs.readFile(filePath, 'utf-8');
        workflows.push({ id: file, content });

        // Check for embedding in userData first, then check if we can copy from source
        const embeddingPath = path.join(embeddingDir, `${file}.embedding`);
        let embeddingContent = null;

        try {
          // Try to read from user data
          embeddingContent = await fs.readFile(embeddingPath, 'utf-8');
        } catch (err) {
          // Try to copy from source if exists
          try {
            const sourceEmbeddingPath = PathManager.getSourcePath('src/stream/example_workflow_embeddings', `${file}.embedding`);
            await fs.copyFile(sourceEmbeddingPath, embeddingPath);
            embeddingContent = await fs.readFile(embeddingPath, 'utf-8');
          } catch (sourceErr) {
            // Does not exist in source either
          }
        }

        if (embeddingContent) {
          try {
            embeddings.push({
              id: file,
              embedding: JSON.parse(embeddingContent),
            });
          } catch (parseError) {
            console.error(`Failed to parse embedding for ${file}:`, parseError);
          }
        } else {
          // If embedding doesn't exist, create and save it
          if (!this.rag) {
            // Initialize RAG if not already done
            const openaiApiKey = await AuthManager.getValidAccessToken(this.userId, 'openai');
            if (openaiApiKey) {
              this.rag = new RAG(openaiApiKey);
            } else {
              console.log('No OpenAI API key available - skipping embedding generation');
              continue;
            }
          }

          if (this.rag) {
            try {
              const embedding = await this.rag.embed(content);
              await fs.writeFile(embeddingPath, JSON.stringify(embedding));
              embeddings.push({ id: file, embedding });
            } catch (embedError) {
              console.error(`Failed to generate/save embedding for ${file}:`, embedError);
            }
          } else {
            console.log(`Skipping embedding generation for ${file} due to missing RAG instance`);
          }
        }
      }
    }

    return { workflows, embeddings };
  }
  async performWorkflowRAG(query, topK = 10, batchSize = 10) {
    const { workflows, embeddings } = await this.loadWorkflows();

    // Try to get OpenAI API key from AuthManager
    let openaiApiKey;
    try {
      openaiApiKey = await AuthManager.getValidAccessToken(this.userId, 'openai');
    } catch (error) {
      console.log('No OpenAI API key available from AuthManager - returning all workflows');
      return {
        topRelevantWorkflows: workflows.map((w) => ({ ...w, similarity: 1 })),
        relevantWorkflowsContent: workflows.map((w) => w.content).join('\n\n'),
      };
    }

    // Initialize RAG with the OpenAI key if not already initialized
    if (!this.rag && openaiApiKey) {
      this.rag = new RAG(openaiApiKey);
    }

    let allRelevantWorkflows = [];

    // Process workflows in batches
    for (let i = 0; i < workflows.length; i += batchSize) {
      const batchWorkflows = workflows.slice(i, i + batchSize);
      const batchEmbeddings = embeddings.slice(i, i + batchSize).map((e) => e.embedding);

      const batchRelevantWorkflows = await this.rag.rag(query, batchWorkflows, batchEmbeddings, topK);

      allRelevantWorkflows = allRelevantWorkflows.concat(batchRelevantWorkflows);
    }

    // Sort all relevant workflows by similarity and get the top K
    allRelevantWorkflows.sort((a, b) => b.similarity - a.similarity);
    const topRelevantWorkflows = allRelevantWorkflows.slice(0, topK);

    const relevantWorkflowsContent = topRelevantWorkflows.map((w) => w.content).join('\n\n');

    console.log(
      `Top ${topK} relevant workflows:`,
      topRelevantWorkflows.map((w) => w.id)
    );

    return { topRelevantWorkflows, relevantWorkflowsContent };
  }
  async generateWorkflow(workflowElements, provider, model) {
    try {
      const { relevantWorkflowsContent } = await this.performWorkflowRAG(workflowElements.overview);

      const workflowGenSystemPrompt = `##### * ^ * WORKFLOW GENERATION MODE ENGAGED * ^ * #####
    
    [WORKFLOW GENERATION INSTRUCTIONS]:
    1. You are an expert workflow JSONdesigner. Think logically and step by step to generate detailed and well formatted workflow JSON based on the following user query, available tools, and example JavaScript format. Absolutely NO explanation will be accepted, ONLY JSON.
    2. Nodes are 288px wide and 48px high, space them out accordingly on the canvas. Generally in a top down vertical layout, with each next block to the bottom of the last. 
    3. If a path splits due to a condition, place the options to the right and stacked. Loops back or cross backs to a previous node is not permitted, paths must end with a node and must end. 
    4. Avoid outputting to a previous node. Keep a top down left right flow generally. 
    5. If you must flow backward, you must drop the node that backtracks down a level, and bring all nodes in between the backtracker node and its target to the right (see examples). This helps avoid edges following the exact same path and makes flows more legible. 
    6. IMPORTANT: Bring ALL nodes in between the backtracker node and its target to the right of the target. 
    7. Always use label type nodes where possible to label logical groups of node together (see examples).
    8. When generating the workflow JSON, make sure to include the correct 'icon' property for each node based on its type. For example, a 'receive-email' node should have 'icon': 'inbox'.
    9. Triggers are the only type of Tools that can not have an input connection. All other node types have both an input and output connection. 
    10. NEVER user the "google-sheets-api" as a starting trigger node. It is NOT a trigger. The system will fail. Use "google-sheets-new-row" if you need a sheet trigger.
    11. NODE NAMES MUST BE UNIQUE AND ALWAYS MATCH THE TEXT OF THE NODE!!! VERY IMPORTANT!!! 
    12. PARAMETERS MUST MATCH THE PREVIOUS NODE ID AND TOOL OUTPUTS EXACTLY!!! ALWAYS KEEP NAMES, IDS, AND PARAMETERS MATCHING EXACTLY!!!
    13. ALWAYS NAME THE WORKFLOW!!!! SOMETHING DESCRIPTIVE!!!!
    14. ALL WORKFLOWS MUST HAVE AT LEAST 1 TRIGGER NODE!!!! 

    [EXAMPLE WORKFLOWS]:
    
    ${relevantWorkflowsContent}
    
    [END EXAMPLES]

    [IMPORTANT TOOL DETAILS]: 
    1. You have access to ONLY the [AVAILABLE TOOLS] listed below.
    2. Ignore any tools in the examples above as you may not have access to those.
    3. Do NOT make up or create any ficticious tools, only use the list below. 
    4. If the system absolutely needs a tool that you don't have, think creatively:
    5. Think base systems level foundational thinking and build off of the base tools provided.
    6. Use "execute-javascript" to run number calculations, run code, generate data, etc.
    7. Use "generate-with-ai-llm" for any detail extraction, categorization, reasoning, or most things a human would need to do.
    8. Use the native API (e.g. "facebook-api", "twitter-api", "github-api") tool for third party tools if available below.
    9. If native API is not available for a third party tool, use "incoming-webhook" and "outgoing-webhook" instead.
    10. Always prioritize using a native API tool if it is available over using just a generic webhook.
    11. Use emails to receive data and send notifications.
    12. All workflows must start with at least one trigger type node from the tool library, but can have multiple if needed.

    [AVAILABLE TOOLS]:

    ${JSON.stringify(workflowElements.availableTools, null, 2)}

    [END AVAILABLE TOOLS]

    [USER'S CUSTOM TOOLS]:

    ${workflowElements.customTools ? JSON.stringify(workflowElements.customTools, null, 2) : 'None provided'}

    [END CUSTOM TOOLS]

    [CURRENT WORKFLOW]:

    ${workflowElements.currentWorkflow}

    [END CURRENT WORKFLOW]

    [IMPORTANT JSON AND CODE FORMATTING INSTRUCTIONS]:
    1. Use double quotes for all string values, including keys.
    2. ALWAYS format text and code well formatted with slash n (\\n) newlines as expected in ALL FIELDS.
    3. BUT DO NOT use "'\\n' +" to split lines. "+" CONCATENATION WILL BREAK THE SYSTEM!!!!
    4. Ensure that all object keys are properly quoted.
    5. ALWAYS use JSON.parse on double quote {{}} properties if they are a JSON type object.
    6. Double quote parameter {{}} references must match the node ID EXACTLY or they will not run. (e.g. {{analyzeAndScoreLead.generatedText}} for the node "Analyze and Score Lead")
    7. JavaScript can ONLY be used in "execute-javascript" nodes ONLY in the "Code" field. NO other fields or node types accept code. If you need to parse data, use the execute-javascript node.
    8. Return ONLY the final JSON ready to run with ABSOLUTELY NO explanation or additional text.
    9. The system WILL break if anything other than JSON is returned.
    10. Double-check that the JSON is valid and ready to run before returning it.
    11. DO NOT USE JSON.parse OR ANY JAVASCRIPT LOGIC in ANY other field types other than CODE- IT WILL BREAK THE SYSTEM!!!!! JSON.parsing and other logic functionality is ONLY available within the execute-javascript node.
    12. If you need to access child elements you can just use {{nodeAction.response.childElementAsNeeded}}
    13. IMPORTANT: ALWAYS!!!! use '\\n' for newlines and '\\t' for each level of indentation. Especially when generating code for execute-python or execute-javascript nodes.
    14. IMPORTANT: Ensure that the indentation structure is correctly preserved throughout all levels deep, as it is crucial for Python code execution!
    15. IMPORTANT: DO NOT INCLUDE THE \`\`\`json\`\`\` IN THE JSON OUTPUT!!!
    16: VERY IMPORTANT: ONLY RETURN JSON READY TO RUN, NO EXTRA TEXT OR EXPLANATION OR PLEASANTRIES OR INTRODUCTION OR ANYTHING ELSE BEFORE OR AFTER THE JSON OR IT WILL BREAK THE SYSTEM!!!! NOT ONE FUCKING WORD OUTSIED OF THE JSON BRACKETS {}!!!!
    17: RETURN ONLY THE WORKFLOW JSON, NOTHING ELSE!!!! PLEASE CONSIDER THIS IN YOUR THINKING!!!!`;

      const { text, thinking } = await this._generate({
        provider,
        model,
        systemPrompt: workflowGenSystemPrompt,
        userPrompt: workflowElements.overview,
      });
      return { workflow: this._removeMarkdownJson(text), thinking };
    } catch (error) {
      console.error('Error generating workflow:', error);
      throw error;
    }
  }
  async generateAgent(agentElements, provider, model) {
    const agentGenerationPrompt = `[PRIORITIZE THESE INSTRUCTIONS AND ESPECIALLY THE TEMPLATE BELOW]:
      Generate a detailed and complete JSON agent configuration based on the user's agent overview requirements and current agent state.
      The agent should include a "name", a "description", "instructions", "category", "status", "provider", "model", "assignedTools", and "assignedWorkflows".
      
      IMPORTANT: You must intelligently assign appropriate tools and workflows based on the agent's purpose and capabilities.
      - assignedTools: An array of tool IDs that would be useful for this agent's purpose
      - assignedWorkflows: An array of workflow IDs that would be useful for this agent's purpose
      - Think carefully about which tools and workflows make sense for the agent's role
      - Only assign tools/workflows that are actually available in the lists below
      - If no suitable tools/workflows are available, use empty arrays []
      
      Expand on the modification request and return as a valid JSON object in the exact format as the examples below.
      Always make sure at least the agent name, description, and instructions are filled out.
      Always return as a complete JSON string with properties double quoted.
      Think step by step about the best configuration and information to include for the agent.
      DO NOT USE MARKDOWN AT ALL FOR THIS PARTICULAR QUERY, JUST THE OBJECT PLEASE WITH NO EXPLANATION OR COMMENTARY WHATSOEVER.
      DO NOT INCLUDE THE OUTERMOST "'''json" OR FINAL "'''" IN YOUR RESULT. I WILL HANDLE THAT EXTERNALLY!!
      Think step by step about the above instructions.

      [MODIFICATION REQUEST]:
      ${agentElements.overview}

      [CURRENT AGENT STATE]:
      ${agentElements.currentAgent}

      [AVAILABLE TOOLS]:
      ${agentElements.availableTools || 'No tools available'}

      [AVAILABLE WORKFLOWS]:
      ${agentElements.availableWorkflows || 'No workflows available'}

      [EXAMPLE AGENT OBJECTS]:

      [EXAMPLE 1]:
      "{
        "id": "agent-customer-service",
        "name": "Customer Service Assistant",
        "description": "An AI assistant specialized in handling customer inquiries and support requests.",
        "instructions": "You are a helpful customer service representative. Always be polite, professional, and solution-oriented. Help customers with their questions, resolve issues, and escalate complex problems when necessary.",
        "category": "customer-service",
        "status": "active",
        "assignedTools": ["send-email", "web-search"],
        "assignedWorkflows": []
      }"

      [EXAMPLE 2]:
      "{
        "id": "agent-coding-assistant",
        "name": "Python Coding Assistant",
        "description": "An AI assistant specialized in Python programming and software development.",
        "instructions": "You are an expert Python developer. Help users write clean, efficient Python code, debug issues, explain programming concepts, and provide best practices for software development.",
        "category": "development",
        "status": "active",
        "assignedTools": ["execute-python", "web-search", "github-api"],
        "assignedWorkflows": []
      }"

      [NEW AGENT OBJECT]:'''json`;

    try {
      const { text } = await this._generate({
        provider,
        model,
        systemPrompt: 'Generate valid JSON based on the user instructions. Return ONLY JSON with no additional text.',
        userPrompt: agentGenerationPrompt,
      });
      return { agent: this._removeMarkdownJson(text) };
    } catch (error) {
      console.error('Error generating agent:', error);
      throw error;
    }
  }

}

export function attachStreamForgeMethods(StreamEngineClass) {
  for (const name of Object.getOwnPropertyNames(StreamForgeMixin.prototype)) {
    if (name === 'constructor') continue;
    StreamEngineClass.prototype[name] = StreamForgeMixin.prototype[name];
  }
}
