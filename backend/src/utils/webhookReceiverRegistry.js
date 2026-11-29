let receiver = null;

/** Register the active WebhookReceiver instance for trigger setup. */
export function registerWebhookReceiver(instance) {
  receiver = instance;
}

export function getWebhookReceiver() {
  if (!receiver) {
    throw new Error('WebhookReceiver is not initialized');
  }
  return receiver;
}
