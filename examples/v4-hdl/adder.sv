module add_bytes(input wire [7:0] a, b, output wire [8:0] total);
  assign total = {1'b0, a} + {1'b0, b};
endmodule
