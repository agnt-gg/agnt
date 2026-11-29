let canvasRequestLoader = null;

/**
 * Register a lazy loader returning the canvas request handler function.
 * Called from App.vue so useRealtimeSync stays decoupled from views/.
 */
export function registerCanvasRequestLoader(loader) {
  canvasRequestLoader = loader;
}

export async function dispatchCanvasRequest(action, args, workspaceId) {
  if (!canvasRequestLoader) {
    throw new Error('Canvas request handler is not registered');
  }
  const handleCanvasRequest = await canvasRequestLoader();
  return handleCanvasRequest(action, args, workspaceId);
}
