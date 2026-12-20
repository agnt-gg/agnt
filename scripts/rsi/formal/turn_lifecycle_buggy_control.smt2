(set-logic QF_LIA)
(declare-const s Int)
(declare-const s_next Int)
(declare-const tool_started Bool)

(assert (and (>= s 0) (<= s 3)))
(assert (and (>= s_next 0) (<= s_next 3)))

; Buggy transition: omits terminal guard on s=3
(assert (or
  (and (= s 0) (= s_next 1) (= tool_started false))
  (and (= s 1) (= s_next 3) (= tool_started false))
  (and (= s 3) (= s_next 1) (= tool_started true))
))

(assert (and (= s 3) (or (not (= s_next 3)) tool_started)))
(check-sat)
