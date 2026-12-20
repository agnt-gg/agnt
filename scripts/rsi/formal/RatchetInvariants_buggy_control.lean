/-
  Planted negative control for Lean 4 anti-vacuity verification.
  Attempts to prove a false claim about RunState; MUST fail kernel typechecking.
-/
inductive RunState where
  | running
  | settled
  deriving DecidableEq

theorem planted_false_claim : RunState.settled = RunState.running := by
  rfl
