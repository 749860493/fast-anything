(module
  (func (export "distance") (param $a i32) (param $b i32) (result i32)
    (local $bits i32) (local $count i32)
    ;; Count the positions where two 32-bit signatures differ.
    (local.set $bits (i32.xor (local.get $a) (local.get $b)))
    (loop $next
      (local.set $count
        (i32.add (local.get $count) (i32.and (local.get $bits) (i32.const 1))))
      (local.set $bits (i32.shr_u (local.get $bits) (i32.const 1)))
      (br_if $next (local.get $bits)))
    (local.get $count)))
