/**
 * Goal-specific tools for the goal task orchestrator
 */

export function getGoalToolSchemas() {
  return [
    {
      type: 'function',
      function: {
        name: 'create_goal',
        description: 'Create a new goal with AI-powered task breakdown and analysis',
        parameters: {
          type: 'object',
          properties: {
            text: {
              type: 'string',
              description: 'The goal description text to analyze and break down into tasks',
            },
            priority: {
              type: 'string',
              enum: ['low', 'medium', 'high', 'urgent'],
              description: 'Priority level for the goal',
              default: 'medium',
            },
            provider: {
              type: 'string',
              description: 'AI provider to use for goal analysis (optional)',
            },
            model: {
              type: 'string',
              description: 'AI model to use for goal analysis (optional)',
            },
          },
          required: ['text'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'list_goals',
        description: 'List all user goals with their current status and progress',
        parameters: {
          type: 'object',
          properties: {
            status: {
              type: 'string',
              enum: ['all', 'planning', 'executing', 'paused', 'completed', 'failed', 'stopped'],
              description: 'Filter goals by status',
              default: 'all',
            },
            limit: {
              type: 'number',
              description: 'Maximum number of goals to return',
              default: 50,
            },
          },
          required: [],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'get_goal_details',
        description: 'Get detailed information about a specific goal including tasks and progress',
        parameters: {
          type: 'object',
          properties: {
            goal_id: {
              type: 'string',
              description: 'The ID of the goal to retrieve details for',
            },
          },
          required: ['goal_id'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'execute_goal',
        description: 'Start execution of a goal and begin processing its tasks',
        parameters: {
          type: 'object',
          properties: {
            goal_id: {
              type: 'string',
              description: 'The ID of the goal to execute',
            },
            provider: {
              type: 'string',
              description: 'AI provider to use for task execution',
            },
            model: {
              type: 'string',
              description: 'AI model to use for task execution',
            },
          },
          required: ['goal_id'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'pause_goal',
        description: 'Pause execution of a running goal',
        parameters: {
          type: 'object',
          properties: {
            goal_id: {
              type: 'string',
              description: 'The ID of the goal to pause',
            },
          },
          required: ['goal_id'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'resume_goal',
        description: 'Resume execution of a paused goal',
        parameters: {
          type: 'object',
          properties: {
            goal_id: {
              type: 'string',
              description: 'The ID of the goal to resume',
            },
          },
          required: ['goal_id'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'delete_goal',
        description: 'Permanently delete a goal and all its associated tasks',
        parameters: {
          type: 'object',
          properties: {
            goal_id: {
              type: 'string',
              description: 'The ID of the goal to delete',
            },
          },
          required: ['goal_id'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'get_goal_status',
        description: 'Get real-time status and progress information for a goal',
        parameters: {
          type: 'object',
          properties: {
            goal_id: {
              type: 'string',
              description: 'The ID of the goal to check status for',
            },
          },
          required: ['goal_id'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'update_task_status',
        description: 'Update the status and progress of a specific task within a goal',
        parameters: {
          type: 'object',
          properties: {
            goal_id: {
              type: 'string',
              description: 'The ID of the goal containing the task',
            },
            task_id: {
              type: 'string',
              description: 'The ID of the task to update',
            },
            status: {
              type: 'string',
              enum: ['pending', 'running', 'completed', 'failed', 'paused'],
              description: 'New status for the task',
            },
            progress: {
              type: 'number',
              description: 'Progress percentage (0-100)',
              minimum: 0,
              maximum: 100,
            },
            output: {
              type: 'string',
              description: 'Task output or result data',
            },
            error: {
              type: 'string',
              description: 'Error message if task failed',
            },
          },
          required: ['goal_id', 'task_id'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'fetch_goal_tasks',
        description: 'Get detailed information about all tasks in a goal',
        parameters: {
          type: 'object',
          properties: {
            goal_id: {
              type: 'string',
              description: 'The ID of the goal to fetch tasks for',
            },
          },
          required: ['goal_id'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'evaluate_goal',
        description: 'Evaluate a completed goal against its success criteria using AI-powered analysis',
        parameters: {
          type: 'object',
          properties: {
            goal_id: {
              type: 'string',
              description: 'The ID of the goal to evaluate',
            },
            evaluation_type: {
              type: 'string',
              enum: ['automatic', 'manual', 'hybrid'],
              description: 'Type of evaluation to perform',
              default: 'automatic',
            },
          },
          required: ['goal_id'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'get_evaluation_report',
        description: 'Get the evaluation report for a goal including scores and feedback',
        parameters: {
          type: 'object',
          properties: {
            goal_id: {
              type: 'string',
              description: 'The ID of the goal to get evaluation report for',
            },
          },
          required: ['goal_id'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'save_as_golden_standard',
        description: 'Save a successfully completed goal as a golden standard template for future reference',
        parameters: {
          type: 'object',
          properties: {
            goal_id: {
              type: 'string',
              description: 'The ID of the goal to save as golden standard',
            },
            category: {
              type: 'string',
              description: 'Category for the golden standard (e.g., "research", "content-creation", "data-analysis")',
            },
          },
          required: ['goal_id', 'category'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'create_and_run_goal',
        description: 'Create a new goal and immediately launch autonomous execution. Use this when the user wants to optimize, research, or iterate on something autonomously. The system will create the goal, break it into tasks, and run an autonomous loop that executes, evaluates, replans, and repeats until the goal passes or max iterations are reached. Progress is streamed in real-time.',
        parameters: {
          type: 'object',
          properties: {
            text: {
              type: 'string',
              description: 'The goal description. Be specific about what to optimize/research and what success looks like.',
            },
            max_iterations: {
              type: 'number',
              description: 'Maximum number of autonomous iterations (default: 20). Each iteration executes tasks, evaluates, and replans.',
              default: 20,
            },
            priority: {
              type: 'string',
              enum: ['low', 'medium', 'high', 'urgent'],
              description: 'Priority level for the goal',
              default: 'high',
            },
            provider: {
              type: 'string',
              description: 'AI provider to use (optional)',
            },
            model: {
              type: 'string',
              description: 'AI model to use (optional)',
            },
          },
          required: ['text'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'execute_goal_autonomous',
        description: 'Launch autonomous execution on an existing goal. The system will run an iterative loop: execute tasks, evaluate results, replan failed tasks, and repeat until the goal passes or max iterations are reached.',
        parameters: {
          type: 'object',
          properties: {
            goal_id: {
              type: 'string',
              description: 'The ID of the goal to execute autonomously',
            },
            max_iterations: {
              type: 'number',
              description: 'Maximum number of autonomous iterations (default: 20)',
              default: 20,
            },
            provider: {
              type: 'string',
              description: 'AI provider to use (optional)',
            },
            model: {
              type: 'string',
              description: 'AI model to use (optional)',
            },
          },
          required: ['goal_id'],
        },
      },
    },
  ];
}
