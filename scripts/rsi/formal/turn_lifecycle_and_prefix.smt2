(set-logic QF_LIA)
(declare-const s Int)
(declare-const s_next Int)
(declare-const tool_started Bool)
(declare-const prefix_frozen Bool)
(declare-const prefix_hash Int)
(declare-const prefix_hash_next Int)

; Domain constraints
(assert (and (>= s 0) (<= s 3)))
(assert (and (>= s_next 0) (<= s_next 3)))

; Orchestrator transition relation (models activeRuns.js + promptElements.js freeze)
(assert (or
  (and (= s 0) (= s_next 1) (= tool_started false))
  (and (= s 1) (= s_next 1))
  (and (= s 1) (= s_next 2) (= tool_started false))
  (and (= s 1) (= s_next 3) (= tool_started false))
  (and (= s 2) (= s_next 3) (= tool_started false))
  (and (= s 3) (= s_next 3) (= tool_started false))
))

; Frozen prompt prefix transition rule
(assert (=> prefix_frozen (= prefix_hash_next prefix_hash)))

; Negated safety conjecture (seeking any counterexample):
(assert (or
  (and (= s 3) (or (not (= s_next 3)) tool_started))
  (and prefix_frozen (not (= prefix_hash_next prefix_hash)))
))
(check-sat)
