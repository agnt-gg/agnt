/-
  Formal Lean 4.32.2 invariants for AGNT's orchestrator turn lifecycle
  and immutable prompt-prefix ratchet.
  Verified directly by the pinned Lean 4 kernel with full constructive proofs.
-/

inductive RunState where
  | idle
  | running
  | aborting
  | settled
  deriving DecidableEq, Repr

inductive ValidStep : RunState → RunState → Bool → Prop where
  | start     : ValidStep .idle .running false
  | toolCall  : ValidStep .running .running true
  | stream    : ValidStep .running .running false
  | cancel    : ValidStep .running .aborting false
  | complete  : ValidStep .running .settled false
  | finishAbt : ValidStep .aborting .settled false
  | absorb    : ValidStep .settled .settled false

theorem settled_absorbs_state :
    ∀ s_next toolStarted,
      ValidStep .settled s_next toolStarted → s_next = .settled ∧ toolStarted = false := by
  intro s_next toolStarted h
  cases h
  exact ⟨rfl, rfl⟩

inductive Reachable : RunState → RunState → Prop where
  | refl (s : RunState) : Reachable s s
  | step {a b c : RunState} {t : Bool} : ValidStep a b t → Reachable b c → Reachable a c

theorem settled_never_escapes_aux :
    ∀ a s, Reachable a s → a = .settled → s = .settled := by
  intro a s h
  induction h with
  | refl _ =>
    intro ha
    exact ha
  | step hstep _ ih =>
    intro ha
    subst ha
    cases hstep
    exact ih rfl

theorem settled_never_escapes :
    ∀ s, Reachable .settled s → s = .settled := by
  intro s h
  exact settled_never_escapes_aux .settled s h rfl

structure PromptPrefix where
  hash : Nat
  frozen : Bool

def stepPrefix (p : PromptPrefix) (newHash : Nat) : PromptPrefix :=
  if p.frozen then p else { hash := newHash, frozen := false }

theorem frozen_prefix_invariant (p : PromptPrefix) (newHash : Nat) (h : p.frozen = true) :
    (stepPrefix p newHash).hash = p.hash ∧ (stepPrefix p newHash).frozen = true := by
  simp [stepPrefix, h]
