;; Rebuild from the project root with
;; npm exec --package=wabt@1.0.39 -- wat2wasm tools/hamming.wat -o src/hamming.wasm
;; Two nearest ORB neighbors. Memory contains 32-byte map rows, 32-byte
;; query rows, then one (index, first, second) i32 triple per map row.
(module
  (memory (export "memory") 1)
  (func (export "search") (param $mapEnd i32) (param $queryEnd i32)
    (local $i i32) (local $j i32) (local $out i32)
    (local $first i32) (local $second i32) (local $best i32) (local $d i32)
    (local $lo v128) (local $hi v128) (local $sum v128)
    (local.set $out (local.get $queryEnd))
    (loop $rows
      (local.set $lo (v128.load (local.get $i)))
      (local.set $hi (v128.load offset=16 (local.get $i)))
      (local.set $first (i32.const 257))
      (local.set $second (i32.const 257))
      (local.set $j (local.get $mapEnd))
      (loop $neighbors
        (local.set $sum
          (i32x4.extadd_pairwise_i16x8_u
            (i16x8.extadd_pairwise_i8x16_u
              (i8x16.add
                (i8x16.popcnt (v128.xor (local.get $lo) (v128.load (local.get $j))))
                (i8x16.popcnt (v128.xor (local.get $hi) (v128.load offset=16 (local.get $j))))))))
        (local.set $d (i32.add
          (i32.add (i32x4.extract_lane 0 (local.get $sum)) (i32x4.extract_lane 1 (local.get $sum)))
          (i32.add (i32x4.extract_lane 2 (local.get $sum)) (i32x4.extract_lane 3 (local.get $sum)))))
        (if (i32.lt_u (local.get $d) (local.get $second))
          (then
            (if (i32.lt_u (local.get $d) (local.get $first))
              (then
                (local.set $second (local.get $first))
                (local.set $first (local.get $d))
                (local.set $best (local.get $j)))
              (else (local.set $second (local.get $d))))))
        (local.set $j (i32.add (local.get $j) (i32.const 32)))
        (br_if $neighbors (i32.lt_u (local.get $j) (local.get $queryEnd))))
      (i32.store (local.get $out) (i32.shr_u (i32.sub (local.get $best) (local.get $mapEnd)) (i32.const 5)))
      (i32.store offset=4 (local.get $out) (local.get $first))
      (i32.store offset=8 (local.get $out) (local.get $second))
      (local.set $out (i32.add (local.get $out) (i32.const 12)))
      (local.set $i (i32.add (local.get $i) (i32.const 32)))
      (br_if $rows (i32.lt_u (local.get $i) (local.get $mapEnd))))))
