module bench;
  reg [7:0] a, b;
  wire [8:0] total;
  integer vectors;
  add_bytes dut(a, b, total);

  initial begin
    vectors = $fopen("vectors.txt", "r");
    if (vectors == 0) $fatal(1, "Cannot open vectors");
    while ($fscanf(vectors, "%d %d", a, b) == 2) begin
      #1;
      $display("%0d", total);
    end
    $fclose(vectors);
  end
endmodule
