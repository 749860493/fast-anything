entity add_bytes is
  port (a, b : in natural range 0 to 255;
        total : out natural range 0 to 511);
end entity;

architecture rtl of add_bytes is
begin
  total <= a + b;
end architecture;
