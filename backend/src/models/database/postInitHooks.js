const postInitHooks = [];
let postInitDone = false;

/** Register a startup callback that runs after database initialization completes. */
export function registerDbPostInitHook(fn) {
  if (postInitDone) {
    Promise.resolve().then(fn).catch((error) => console.error('Error in database post-init hook:', error));
  } else {
    postInitHooks.push(fn);
  }
}

export async function runDbPostInitHooks() {
  for (const hook of postInitHooks) {
    try {
      await hook();
    } catch (error) {
      console.error('Error in database post-init hook:', error);
    }
  }
  postInitDone = true;
}
