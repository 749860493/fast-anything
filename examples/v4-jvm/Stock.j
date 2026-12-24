.class public Stock
.super java/lang/Object

; Closing stock = opening stock + receipts - shipments.
.method public static afterShift(III)I
    .limit stack 2
    .limit locals 3
    iload_0
    iload_1
    iadd
    iload_2
    isub
    ireturn
.end method
