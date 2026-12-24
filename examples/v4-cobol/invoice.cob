identification division.
program-id. invoice.
data division.
working-storage section.
01 order-count pic 99.
01 order-row.
   05 subtotal-cents pic 9(6).
   05 delivery-code pic 9.
01 charge-cents pic 9(7).

procedure division.
    accept order-count
    perform order-count times
        accept order-row
        perform price-order
        display charge-cents
    end-perform
    goback.

price-order.
    move subtotal-cents to charge-cents
    evaluate delivery-code
        when 0 continue
        when 1 add 500 to charge-cents
        when 2 add 900 to charge-cents
    end-evaluate.
