<template>
  <div v-if="planStatus === 'past_due'" class="billing-section past-due-notice" role="alert">
    <div class="notice-icon">⚠️</div>
    <div class="notice-content">
      <h3>Payment Attention Needed</h3>
      <p>
        Your latest subscription renewal payment did not go through. Your workspace stays active during our 72-hour grace window — please update your payment method to avoid interruption.
      </p>
      <a href="https://agnt.gg/account" target="_blank" rel="noopener noreferrer" class="action-button past-due-cta">
        Update Payment Method
      </a>
    </div>
  </div>

  <div v-if="scheduledPlanChange" class="billing-section scheduled-change-notice" :class="{ 'upgrade-notice': isScheduledUpgrade }">
    <div class="notice-icon">{{ isScheduledUpgrade ? '🎉' : '⚠️' }}</div>
    <div class="notice-content">
      <h3>Scheduled Plan Change</h3>
      <p>
        You will be {{ isScheduledUpgrade ? 'upgraded' : 'downgraded' }} from <strong>{{ scheduledPlanChange.currentPlanName }}</strong> to
        <strong>{{ scheduledPlanChange.newPlanName }}</strong> on <strong>{{ formatDate(scheduledPlanChange.effectiveDate) }}</strong>.
      </p>
      <p class="notice-subtext">Your current {{ scheduledPlanChange.currentPlanName }} features remain active until then.</p>
      <button @click="$emit(isScheduledUpgrade ? 'cancel-upgrade' : 'cancel-downgrade')" class="cancel-change-button" :disabled="loading">
        {{ loading ? 'Processing...' : isScheduledUpgrade ? 'Cancel Upgrade' : 'Cancel Downgrade' }}
      </button>
    </div>
  </div>
</template>

<script>
export default {
  name: 'BillingStatusBanners',
  props: {
    planStatus: { type: String, default: '' },
    scheduledPlanChange: { type: Object, default: null },
    isScheduledUpgrade: { type: Boolean, default: false },
    loading: { type: Boolean, default: false },
    formatDate: { type: Function, required: true },
  },
  emits: ['cancel-upgrade', 'cancel-downgrade'],
};
</script>

<style scoped>
.past-due-notice {
  display: flex;
  gap: 14px;
  align-items: flex-start;
  border: 1px solid var(--color-red);
  background: var(--color-darker-0);
}
.past-due-cta {
  display: inline-block;
  margin-top: 10px;
  padding: 8px 16px;
  border-radius: 8px;
  background: var(--color-primary);
  color: var(--on-fill-accent);
  font-weight: 600;
  text-decoration: none;
}
</style>
